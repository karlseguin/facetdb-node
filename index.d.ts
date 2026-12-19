// Node binding for facetdb, a faceted search index.
//
// Changes (insert, patch, delete) are queued and become visible to queries
// once update applies them.

// The longest key of a 'mapped' database, in bytes.
export const MAX_KEY_LEN: number;
// The longest payload, in bytes.
export const MAX_PAYLOAD_LEN: number;
// The payload cache's size when the config doesn't give one: 64MB.
export const DEFAULT_PAYLOAD_CACHE_SIZE: number;

export interface Config {
	// The SQLite database file, created if missing.
	path: string;
	// None by default. '/' makes "tea/green" a child of "tea".
	hierarchySep?: string;
	// Facets with these names aren't indexed as sets: their value is numeric
	// and queries can sort by them.
	sortFields?: string[];
	// Facets whose name matches one of these can be filtered on, but not
	// counted: asking for their values fails with 'IsolatedFacet'. They don't
	// slow down counting other facets. A pattern is a name, or a prefix ending
	// with '*' ("fav:*").
	isolated?: string[];
	// Full text search (Query.text). Facets with these names are text to
	// search, not sets. Like a sort field, a document has one value per field
	// (adding one replaces it). The first is the title: what the document is
	// called. It ranks higher than the other fields: a word found in it counts
	// twice as much, a title with the query's words together, in order, ranks
	// first, and a shorter title ranks a little higher. hierarchySep must then
	// be an ASCII character that isn't a letter or a digit. At most 127
	// fields. A text field can't be empty, repeated, a sort field or one of
	// textCategories and textAttributes. Those can't be empty, repeated, in
	// both lists, sort fields, or given without text fields
	// ('InvalidTextFields'). With text fields, the empty facet name is
	// reserved for the text index.
	textFields?: string[];
	// Facets whose values (e.g. "category:alcohol/wine") name what a document
	// is. Text that names one finds its documents, and ranks those that are
	// what the query names first: "beer" is beer, not root beer.
	textCategories?: string[];
	// Facets whose values describe a document ("ingredient:chicken",
	// "diet:vegan"). Text that names one finds its documents too.
	textAttributes?: string[];
	// How documents are identified. It's fixed when the database is created:
	// opening it with the other fails with 'IdModeMismatch'. With 'raw' (the
	// default), by a number: an integer from 0 to 4294967295, best dense,
	// since holes cost memory. With 'mapped', by a string of 1 to MAX_KEY_LEN
	// bytes, mapped to a dense internal id that's reused once the document is
	// deleted. Results then have keys instead of docs.
	idMode?: 'raw' | 'mapped';
	// How durable a committed change is. 'normal' (the default) survives the
	// process crashing: if the OS crashes (or the power fails) the last
	// commits can be lost, but the database is never corrupted. With 'full',
	// every commit is fsync'd, so nothing committed is ever lost. Use Changes
	// to commit many changes with one fsync.
	sync?: 'normal' | 'full';
	// What a document's payload is. It isn't stored: it only decides what
	// writes check and whether queries can return payloads in JSON. 'bytes'
	// (the default) is anything. 'json' is JSON, which the caller guarantees
	// (it isn't checked). 'jsonChecked' is JSON, checked when a change is
	// queued ('InvalidJson').
	payloadMode?: 'bytes' | 'json' | 'jsonChecked';
	// The most memory, in bytes, that recently returned payloads are kept in,
	// so that queries don't read them from SQLite again. 0 for no cache, and
	// DEFAULT_PAYLOAD_CACHE_SIZE when it isn't given. An update only drops the
	// payloads it changes.
	payloadCacheSize?: number;
}

// A facet's value. A number is written as String() does, for sort fields.
export type FacetValue = string | number;

// A document's facets: { name: value } or { name: [value, ...] }, or
// [name, value] pairs.
export type Facets = Record<string, FacetValue | FacetValue[]> | [name: string, value: FacetValue | FacetValue[]][];

// Values within a clause are OR'd, clauses are AND'd. As an object, there's
// one clause per facet. Pairs can have several for the same one.
export type Clauses = Record<string, FacetValue | FacetValue[]> | [name: string, values: FacetValue | FacetValue[]][];

// A string is utf-8 encoded.
export type Payload = string | Uint8Array;

export interface Patch {
	add?: Facets;
	// Applied first. An empty value ('') removes every value of that facet.
	remove?: Facets;
	// undefined or null keeps the document's, an empty one ('') removes it.
	payload?: Payload | null;
}

// Asks for the counts of a facet's values: the children of parent, or the
// facet's top level without one.
export interface FacetRequest {
	name: string;
	parent?: string;
	// 0 (the default) for every value
	limit?: number;
	// Values with fewer documents are left out. 0 includes empty values.
	minCount?: number;
	// Highest count first (then by name), instead of by name.
	byCount?: boolean;
	// Count with the query's clause for this facet applied. By default counts
	// are disjunctive: as if the query had no clause for this facet.
	conjunctive?: boolean;
}

export interface Query {
	// 0 (the default) to only get the total and the facets
	limit?: number;
	offset?: number;
	// One of Config.sortFields. Document id order without one. Ties are in
	// document id order (with 'mapped', the internal ids': not the keys').
	sort?: string;
	desc?: boolean;
	clauses?: Clauses;
	// A string is a request with only a name.
	facets?: (string | FacetRequest)[];
	// Full text search. Only documents that match every word (or, when the
	// clauses leave none of those, any word: Result.partial), as if it were
	// another clause. Ranked: documents matching every word first, then those
	// that are what the query names, then the best matches (or, with a sort,
	// in its order). Text without words to search for ("the") is ignored.
	// Without Config.textFields, it fails with 'NoTextFields'.
	text?: string;
	// Result.payloads too.
	payloads?: boolean;
	// Result.json too: the whole result as one JSON object, to send as is:
	//   {"total":2,"generation":7,"partial":false,"text_ignored":false,
	//    "results":[...],
	//    "facets":[{"name":"category","parent":"","values":[
	//      {"value":"tea","count":2,"has_children":true}]}]}
	// results are the ids (numbers) or keys (strings) or, with payloads, the
	// payloads as they are (null for a document without one), which needs a
	// JSON Config.payloadMode ('PayloadsNotJson'). facets are in the order of
	// Query.facets. Invalid UTF-8 in keys and facets becomes U+FFFD.
	json?: boolean;
}

export interface Value {
	value: string;
	count: number;
	hasChildren: boolean;
}

export interface Panel {
	name: string;
	parent: string;
	values: Value[];
}

export interface Result {
	// number of matching documents
	total: number;
	// identifies the snapshot the query ran on
	generation: number;
	// with idMode 'raw', null otherwise
	docs: number[] | null;
	// with idMode 'mapped', null otherwise
	keys: string[] | null;
	// one per Query.facets, in the same order
	panels: Panel[];
	// No document matched every word of Query.text, these match some of them
	partial: boolean;
	// Query.text had no words to search for ("the", "a"): it was ignored, as
	// if there was no text
	textIgnored: boolean;
	// With Query.payloads: one per doc or key, null for a document without
	// one. Payloads are read after the query: an update since generation can
	// make one newer, or missing.
	payloads: (Buffer | null)[] | null;
	// With Query.json
	json: Buffer | null;
}

export interface Child {
	name: string;
	value: string;
	count: number;
}

// An error from facetdb, identified by its code: the error's name
// ('UnknownSortField', 'InvalidJson', ...). 'Closed' and 'Busy' are the
// binding's own. Wrong argument types are TypeErrors and RangeErrors instead.
export class FacetdbError extends Error {
	code: string;
	constructor(code: string);
}

// Queued changes: what Database and Changes share. A number is a document's
// id (idMode 'raw'), a string is its key ('mapped').
declare class Writer {
	// Queues the document, replacing what it had. A document without facets
	// is deleted. Without a payload (or with an empty one), it has none.
	insert(id: number | string, facets: Facets, payload?: Payload | null): void;
	// Queues changes to the document's facets. Removes are applied first, and
	// a remove with an empty value removes every value of that facet. A sort
	// field or a text field has one value, so adding one replaces the old one.
	// If the document doesn't exist it's created; if it has no facets left
	// it's deleted, payload included.
	patch(id: number | string, patch: Patch): void;
	delete(id: number | string): void;
}

export class Database extends Writer {
	// Applies everything queued and publishes a new snapshot for queries. It
	// runs on a thread of node's pool, so a big update doesn't block the
	// event loop.
	update(): Promise<void>;
	// The same, blocking until it's done.
	updateSync(): void;
	query(query?: Query): Result;
	// The direct children of a facet value, sorted by name, with how many
	// documents have each. Without a value, the facet's top level.
	children(name: string, value?: string): Child[];
	changes(): Changes;
	// Also closes the database's Changes. Using it afterwards fails with
	// 'Closed'. Fails with 'Busy' while an update() is running.
	close(): void;
	[Symbol.dispose](): void;
}

// A group of changes committed atomically, with one write (and with sync
// 'full', one fsync) for all of them. Each change is validated as it's added,
// like Database.insert and friends do: one that fails isn't added, the others
// still are. Committed changes are visible once Database.update applies them.
export class Changes extends Writer {
	// Queues them all in one commit. On success the Changes is empty and can
	// be reused; on error nothing was committed.
	commit(): void;
	// Discards whatever wasn't committed.
	close(): void;
	[Symbol.dispose](): void;
}

// A string is a Config with only a path.
export function open(config: Config | string): Database;
