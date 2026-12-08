# facetdb-node

Node binding for [facetdb](https://www.facetdb.net), a faceted search index. Documentation at https://www.facetdb.net/library/node/.

```js
const facetdb = require('@karlseguin/facetdb');

const db = facetdb.open({
	path: 'shop.db',
	hierarchySep: '/',
	sortFields: ['price'],
});

db.insert(1, { category: 'tea/green', brand: 'acme', tag: ['organic', 'loose'], price: 12.5 });
await db.update(); // changes are visible to queries once applied

const r = db.query({
	limit: 20,
	sort: 'price',
	clauses: { category: 'tea' },
	facets: [{ name: 'brand', minCount: 1, byCount: true }],
});
// r.total, r.docs, r.panels

db.close();
```

Facets are an object (`{ name: value }`, or `{ name: [value, ...] }` for
several values) or an array of `[name, value]` pairs. A number is written as
`String()` does, for sort fields.

### Full text search

Text to search is added like any other facet: `textFields` names the facets
that hold it. The first is the title, what the document is called, which ranks
higher than the other fields. The values of `textCategories` and
`textAttributes` are searched as words that say what a document is, or
describe it:

```js
const db = facetdb.open({
	path: 'shop.db',
	hierarchySep: '/',
	textFields: ['name'],
	textCategories: ['category'],
	textAttributes: ['diet', 'ingredient'],
});

db.insert(1, { name: 'Heineken Lager', category: 'alcohol/beer' });
db.insert(2, { name: 'Non-Alcoholic Beer', category: 'beverages/alcohol-free' });
await db.update();

// [1]: lager is alcohol (its category says so), non-alcoholic beer isn't
db.query({ text: 'alcohol', limit: 20 }).docs;
```

`text` works with clauses, facets, sorting and paging. Results that match
every word come first, then those that are what the query names, then the best
matches (or, with `sort`, its order). When no document has every word, the
result has those that match some and `partial` is set.

### Payloads

A document can have a payload: bytes stored with it (the last argument of
`insert`, and `payload` in a `patch`), which queries return instead of only
ids. With a JSON `payloadMode`, a query can also return the whole result as one
JSON object, to send as it is:

```js
const db = facetdb.open({ path: 'shop.db', payloadMode: 'json' });

db.insert(1, { category: 'tea' }, JSON.stringify({ name: 'Sencha', price: 12.5 }));
await db.update();

let r = db.query({ limit: 20, payloads: true });
// r.payloads[0] is a Buffer: {"name":"Sencha","price":12.5}

r = db.query({ limit: 20, payloads: true, json: true });
// r.json is a Buffer: {"total":1,...,"results":[{"name":"Sencha","price":12.5}],"facets":[]}
```

A payload is a string or a `Buffer`/`Uint8Array`. A `patch` without one keeps
the document's, and an empty one (`''`) removes it. `'jsonChecked'` rejects a
payload that isn't JSON (`InvalidJson`). Payloads are read after the query, so
one can be newer than `generation`, or missing (`null`) when the document was
deleted since.

### The rest

- `db.changes()` commits many changes at once: `insert`, `patch` and `delete`
  on it, then `commit()` and `close()`.
- `idMode: 'mapped'` identifies documents by a string key instead of a number:
  pass the key where the id goes. Results have `keys` instead of `docs`.
- `db.update()` returns a promise and runs off the event loop.
  `db.updateSync()` blocks. Everything else is synchronous.
- Errors are `FacetdbError`s with a `code`: `err.code === 'UnknownSortField'`.
- Types are in `index.d.ts`.

## Building

The addon links `libfacetdb.a` statically, so there's nothing else to install.
It's built from the facetdb release named in `FACETDB_VERSION` (needs zig,
curl and node's headers, which come with node):

```sh
scripts/build-lib                    # download FACETDB_VERSION's release
scripts/build-lib --local            # build ../facetdb, ReleaseFast (also needs llvm-objcopy)
scripts/build-lib --local ~/src/facetdb -Doptimize=Debug
PLATFORMS=linux-x64 scripts/build-lib
```

It goes in `lib/<platform>-<arch>/facetdb.node` (not committed), and the header
in `include/`. Only `facetdb_*` symbols are global in the archive, so its
SQLite doesn't clash with node's own (`node:sqlite`). The addon only uses
Node-API, so one build works with every node version (20 and up).

It's built for linux (glibc) and macOS, on x64 and arm64.

```sh
npm test
```
