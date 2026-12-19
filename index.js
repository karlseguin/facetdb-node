// Node binding for facetdb, a faceted search index.
//
// This file checks and normalizes arguments; the addon (src/facetdb.c, built
// by scripts/build-lib into lib/<platform>-<arch>/) converts them and calls
// facetdb, which is linked into it statically.
//
// Changes (insert, patch, delete) are queued and become visible to queries
// once update applies them.
'use strict';

const native = load();

// An error from facetdb, identified by its code: the error's name
// ('UnknownSortField', 'InvalidJson', ...). 'Closed' and 'Busy' are the
// binding's own. Wrong argument types are TypeErrors and RangeErrors instead.
class FacetdbError extends Error {
	constructor(code) {
		super('facetdb: ' + code);
		this.name = 'FacetdbError';
		this.code = code;
	}
}
native.init(FacetdbError);

// The longest key of a 'mapped' database, in bytes.
const MAX_KEY_LEN = 512;
// The longest payload, in bytes.
const MAX_PAYLOAD_LEN = 16 * 1024 * 1024;
// The payload cache's size when the config doesn't give one: 64MB.
const DEFAULT_PAYLOAD_CACHE_SIZE = 64 * 1024 * 1024;

const ID_MODES = { raw: 0, mapped: 1 };
const SYNCS = { normal: 0, full: 1 };
const PAYLOAD_MODES = { bytes: 0, json: 1, jsonChecked: 2 };

function load() {
	const dir = process.platform + '-' + process.arch;
	try {
		return require('./lib/' + dir + '/facetdb.node');
	} catch (err) {
		if (err.code !== 'MODULE_NOT_FOUND') {
			throw err;
		}
		throw new Error('facetdb: no library for ' + dir + ' (linux and macOS, x64 and arm64, are supported; see scripts/build-lib)', { cause: err });
	}
}

function open(config) {
	if (typeof config === 'string') {
		config = { path: config };
	}
	if (config === null || typeof config !== 'object' || typeof config.path !== 'string') {
		throw new TypeError('facetdb: open needs a path');
	}
	const handle = native.open(
		config.path,
		separator(config.hierarchySep),
		names(config.sortFields, 'sortFields'),
		names(config.isolated, 'isolated'),
		names(config.textFields, 'textFields'),
		names(config.textCategories, 'textCategories'),
		names(config.textAttributes, 'textAttributes'),
		choice(ID_MODES, config.idMode, 'idMode'),
		choice(SYNCS, config.sync, 'sync'),
		choice(PAYLOAD_MODES, config.payloadMode, 'payloadMode'),
		cacheSize(config.payloadCacheSize),
	);
	return new Database(handle);
}

// Queued changes: what Database and Changes share. A number is a document's
// id, a string is its key.
class Writer {
	// The addon's database or changes
	_handle;

	constructor(handle) {
		this._handle = handle;
	}

	insert(id, facets, payload) {
		native.insert(this._handle, docId(id), flatten(facets), bytes(payload));
	}

	patch(id, changes) {
		if (changes === null || typeof changes !== 'object') {
			throw new TypeError('facetdb: patch needs { add, remove, payload }');
		}
		native.patch(this._handle, docId(id), flatten(changes.add), flatten(changes.remove), bytes(changes.payload));
	}

	delete(id) {
		native.delete(this._handle, docId(id));
	}
}

class Database extends Writer {
	// Runs on a thread of node's pool, so a big update doesn't block the event
	// loop.
	update() {
		try {
			return native.update(this._handle);
		} catch (err) {
			return Promise.reject(err);
		}
	}

	updateSync() {
		native.updateSync(this._handle);
	}

	query(query = {}) {
		if (query === null || typeof query !== 'object') {
			throw new TypeError('facetdb: query needs an object');
		}
		return native.query(
			this._handle,
			u32(query.limit, 'limit'),
			u32(query.offset, 'offset'),
			text(query.sort, 'sort'),
			!!query.desc,
			clauses(query.clauses),
			requests(query.facets),
			text(query.text, 'text'),
			!!query.payloads,
			!!query.json,
		);
	}

	children(name, value = '') {
		return native.children(this._handle, text(name, 'name'), text(value, 'value'));
	}

	changes() {
		return new Changes(native.changes(this._handle), this);
	}

	// Also closes the database's Changes. Fails with 'Busy' while an update()
	// is running.
	close() {
		native.close(this._handle);
	}

	[Symbol.dispose]() {
		this.close();
	}
}

class Changes extends Writer {
	// The changes are the database's: it isn't collected (and so closed)
	// before them.
	_db;

	constructor(handle, db) {
		super(handle);
		this._db = db;
	}

	commit() {
		native.changesCommit(this._handle);
	}

	// Discards whatever wasn't committed.
	close() {
		native.changesClose(this._handle);
	}

	[Symbol.dispose]() {
		this.close();
	}
}

function docId(id) {
	if (typeof id === 'string') {
		return id;
	}
	if (typeof id !== 'number') {
		throw new TypeError('facetdb: a document is identified by a number or a string');
	}
	if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) {
		throw new RangeError('facetdb: a document id is an integer from 0 to 4294967295');
	}
	return id;
}

function u32(value, name) {
	if (value === undefined || value === null) {
		return 0;
	}
	if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
		throw new RangeError('facetdb: ' + name + ' must be an integer from 0 to 4294967295');
	}
	return value;
}

function text(value, name) {
	if (value === undefined || value === null) {
		return '';
	}
	if (typeof value !== 'string') {
		throw new TypeError('facetdb: ' + name + ' must be a string');
	}
	return value;
}

function names(list, name) {
	if (list === undefined || list === null) {
		return [];
	}
	if (!Array.isArray(list) || !list.every((s) => typeof s === 'string')) {
		throw new TypeError('facetdb: ' + name + ' must be an array of strings');
	}
	return list;
}

function choice(choices, value, name) {
	if (value === undefined || value === null) {
		return 0;
	}
	if (!Object.hasOwn(choices, value)) {
		throw new TypeError('facetdb: ' + name + ' must be one of ' + Object.keys(choices).join(', '));
	}
	return choices[value];
}

// What the addon passes as facetdb_config.payload_cache_size: 0 is the
// default there, and a negative size is no cache.
function cacheSize(size) {
	if (size === undefined || size === null) {
		return 0;
	}
	if (!Number.isSafeInteger(size) || size < 0) {
		throw new TypeError('facetdb: payloadCacheSize must be an integer from 0 to Number.MAX_SAFE_INTEGER');
	}
	return size === 0 ? -1 : size;
}

// One byte: '/' or its code.
function separator(sep) {
	if (sep === undefined || sep === null || sep === '') {
		return 0;
	}
	const code = typeof sep === 'string' && sep.length === 1 ? sep.charCodeAt(0) : sep;
	if (!Number.isInteger(code) || code < 0 || code > 255) {
		throw new TypeError('facetdb: hierarchySep must be a single byte character');
	}
	return code;
}

// A facet's value, or a sort field's number.
function scalar(value) {
	if (typeof value === 'string') {
		return value;
	}
	if (typeof value === 'number' && Number.isFinite(value)) {
		return String(value);
	}
	throw new TypeError('facetdb: a value must be a string or a finite number');
}

// Calls fn(name, values) for each entry of { name: values } or of
// [[name, values], ...], where values is one value or an array of them.
function entries(list, what, fn) {
	if (list === undefined || list === null) {
		return;
	}
	if (typeof list !== 'object') {
		throw new TypeError('facetdb: ' + what + ' must be an object or an array of [name, value] pairs');
	}
	const pairs = Array.isArray(list) ? list : Object.entries(list);
	for (const pair of pairs) {
		if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
			throw new TypeError('facetdb: ' + what + ' must be an object or an array of [name, value] pairs');
		}
		fn(pair[0], pair[1]);
	}
}

// [name, value, name, value, ...]
function flatten(facets) {
	const flat = [];
	entries(facets, 'facets', (name, values) => {
		if (Array.isArray(values)) {
			for (const value of values) {
				flat.push(name, scalar(value));
			}
		} else {
			flat.push(name, scalar(values));
		}
	});
	return flat;
}

// [[name, value, ...], ...]
function clauses(list) {
	const out = [];
	entries(list, 'clauses', (name, values) => {
		const clause = [name];
		if (Array.isArray(values)) {
			for (const value of values) {
				clause.push(scalar(value));
			}
		} else {
			clause.push(scalar(values));
		}
		out.push(clause);
	});
	return out;
}

// [[name, parent, limit, minCount, byCount, conjunctive], ...]
function requests(list) {
	if (list === undefined || list === null) {
		return [];
	}
	if (!Array.isArray(list)) {
		throw new TypeError('facetdb: facets must be an array');
	}
	return list.map((request) => {
		if (typeof request === 'string') {
			return [request, '', 0, 0, false, false];
		}
		if (request === null || typeof request !== 'object' || typeof request.name !== 'string') {
			throw new TypeError('facetdb: a facet request is a name or an object with a name');
		}
		return [
			request.name,
			text(request.parent, 'parent'),
			u32(request.limit, 'limit'),
			u32(request.minCount, 'minCount'),
			!!request.byCount,
			!!request.conjunctive,
		];
	});
}

// A payload: null and undefined stay null (none, or for a patch, unchanged).
function bytes(payload) {
	if (payload === undefined || payload === null) {
		return null;
	}
	if (typeof payload === 'string') {
		return Buffer.from(payload);
	}
	if (payload instanceof Uint8Array) {
		return payload;
	}
	throw new TypeError('facetdb: a payload must be a string, a Buffer or a Uint8Array');
}

module.exports = { open, Database, Changes, FacetdbError, MAX_KEY_LEN, MAX_PAYLOAD_LEN, DEFAULT_PAYLOAD_CACHE_SIZE };
