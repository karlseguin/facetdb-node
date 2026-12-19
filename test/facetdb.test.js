'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const facetdb = require('..');

function tempPath(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facetdb-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, 'db');
}

function open(t, config = {}) {
	const db = facetdb.open({ path: tempPath(t), ...config });
	t.after(() => db.close());
	return db;
}

function throwsCode(fn, code) {
	assert.throws(fn, (err) => {
		assert.ok(err instanceof facetdb.FacetdbError, String(err));
		assert.equal(err.code, code);
		return true;
	});
}

function values(panel) {
	return panel.values.map((v) => `${v.value}:${v.count}${v.hasChildren ? '+' : ''}`).join(' ');
}

test('round trip', (t) => {
	const db = open(t, { hierarchySep: '/', sortFields: ['price'] });

	db.insert(1, { category: 'tea/green', brand: 'a', price: 5 });
	db.insert(2, { category: 'tea/black', brand: 'b', price: '3' });
	db.insert(3, [['category', 'tea/green'], ['brand', 'b'], ['price', 9]]);
	db.insert(4, { category: 'coffee', brand: 'a', price: 1 });
	db.updateSync();

	const r = db.query({
		limit: 10,
		sort: 'price',
		desc: true,
		clauses: { category: 'tea' },
		facets: [
			{ name: 'category', minCount: 1 },
			{ name: 'category', parent: 'tea', minCount: 1 },
			{ name: 'brand', minCount: 1, byCount: true },
		],
	});
	assert.equal(r.total, 3);
	assert.deepEqual(r.docs, [3, 1, 2]);
	assert.equal(r.keys, null);
	assert.equal(r.payloads, null);
	assert.equal(r.json, null);
	assert.equal(r.generation, 1);
	assert.deepEqual(r.panels, [
		{ name: 'category', parent: '', values: [{ value: 'coffee', count: 1, hasChildren: false }, { value: 'tea', count: 3, hasChildren: true }] },
		{ name: 'category', parent: 'tea', values: [{ value: 'tea/black', count: 1, hasChildren: false }, { value: 'tea/green', count: 2, hasChildren: false }] },
		{ name: 'brand', parent: '', values: [{ value: 'b', count: 2, hasChildren: false }, { value: 'a', count: 1, hasChildren: false }] },
	]);

	assert.deepEqual(db.children('category', 'tea'), [
		{ name: 'category', value: 'tea/black', count: 1 },
		{ name: 'category', value: 'tea/green', count: 2 },
	]);
	assert.deepEqual(db.children('category').map((c) => c.value), ['coffee', 'tea']);

	db.delete(3);
	db.updateSync();
	const all = db.query({ limit: 10 });
	assert.equal(all.total, 3);
	assert.deepEqual(all.docs, [1, 2, 4]);
});

test('query options', (t) => {
	const db = open(t);
	for (let i = 0; i < 10; i++) {
		db.insert(i, { color: ['red', 'blue'][i % 2], size: i % 3 });
	}
	db.updateSync();

	let r = db.query({
		limit: 2,
		offset: 1,
		clauses: { color: 'red', size: [0, '1'] },
		facets: ['color', { name: 'color', conjunctive: true }, { name: 'size', limit: 1, byCount: true }],
	});
	// red: 0 2 4 6 8, of which size 0 or 1: 0 4 6
	assert.equal(r.total, 3);
	assert.deepEqual(r.docs, [4, 6]);
	assert.deepEqual(r.panels.map(values), ['blue:4 red:3', 'blue:0 red:3', '0:2']);

	// totals and facets only
	r = db.query({ facets: ['color'] });
	assert.equal(r.total, 10);
	assert.deepEqual(r.docs, []);
	assert.equal(r.panels.length, 1);

	assert.equal(db.query().total, 10);
});

test('multiple values and repeated clauses', (t) => {
	const db = open(t);
	db.insert(1, { tag: ['organic', 'sale'] });
	db.insert(2, { tag: 'organic' });
	db.insert(3, [['tag', 'sale'], ['tag', 'new']]);
	db.updateSync();

	// values of a clause are OR'd
	assert.deepEqual(db.query({ limit: 10, clauses: { tag: ['organic', 'new'] } }).docs, [1, 2, 3]);
	// clauses are AND'd, and an array of pairs can have two for one facet
	assert.deepEqual(db.query({ limit: 10, clauses: [['tag', 'organic'], ['tag', 'sale']] }).docs, [1]);
});

test('patch', (t) => {
	const db = open(t, { sortFields: ['price'] });
	db.insert(1, { tag: ['a', 'b'], price: 5 });
	db.patch(1, { add: { tag: 'c', price: 7 }, remove: { tag: 'a' } });
	db.patch(2, { add: { tag: 'c' } }); // creates it
	db.updateSync();

	let r = db.query({ limit: 10, sort: 'price', facets: [{ name: 'tag', minCount: 1 }] });
	assert.deepEqual(r.docs, [1, 2]);
	assert.equal(values(r.panels[0]), 'b:1 c:2');

	// an empty value removes every value, no facets left deletes
	db.patch(1, { remove: { tag: '', price: '' } });
	db.updateSync();
	r = db.query({ limit: 10 });
	assert.deepEqual(r.docs, [2]);
});

test('keys', (t) => {
	const file = tempPath(t);
	const db = facetdb.open({ path: file, idMode: 'mapped', sortFields: ['rank'] });

	db.insert('sku-b', { color: 'red', rank: 2 });
	db.insert('sku-a', { color: 'red', rank: 1 });
	db.insert('sku-c', { color: 'blue', rank: 3 });
	db.patch('sku-c', { add: { color: 'red' }, remove: { color: 'blue' } });
	db.delete('sku-b');
	db.updateSync();

	const r = db.query({ limit: 10, sort: 'rank', desc: true, clauses: { color: 'red' } });
	assert.equal(r.total, 2);
	assert.deepEqual(r.keys, ['sku-c', 'sku-a']);
	assert.equal(r.docs, null);

	throwsCode(() => db.insert('', { a: 'b' }), 'InvalidKey');
	throwsCode(() => db.insert('k'.repeat(facetdb.MAX_KEY_LEN + 1), { a: 'b' }), 'KeyTooLong');
	throwsCode(() => db.insert(1, { a: 'b' }), 'WrongIdMode');
	db.insert('k'.repeat(facetdb.MAX_KEY_LEN), { a: 'b' });

	db.close();
	throwsCode(() => facetdb.open({ path: file }), 'IdModeMismatch');
});

test('changes', (t) => {
	const db = open(t, { sync: 'full', sortFields: ['n'] });
	db.insert(9, { color: 'red' });
	db.updateSync();

	const changes = db.changes();
	for (let i = 0; i < 5; i++) {
		changes.insert(i, { color: 'red', n: i });
	}
	changes.patch(0, { add: { color: 'blue' }, remove: { color: 'red' } });
	changes.delete(9);
	// a failed change isn't added, the others still are
	throwsCode(() => changes.insert(5, { n: 'x' }), 'InvalidSortValue');
	throwsCode(() => changes.insert('k', { a: 'b' }), 'WrongIdMode');

	// nothing until committed and updated
	db.updateSync();
	assert.deepEqual(db.query({ limit: 10 }).docs, [9]);
	changes.commit();
	db.updateSync();
	assert.deepEqual(db.query({ limit: 10, clauses: { color: 'red' } }).docs, [1, 2, 3, 4]);

	// reusable after a commit
	changes.delete(1);
	changes.commit();
	db.updateSync();
	assert.equal(db.query().total, 4);

	changes.close();
	changes.close();
	throwsCode(() => changes.commit(), 'Closed');
	throwsCode(() => changes.insert(1, { a: 'b' }), 'Closed');
});

test('changes with keys', (t) => {
	const db = open(t, { idMode: 'mapped' });
	const changes = db.changes();
	changes.insert('a', { x: 1 });
	changes.insert('b', { x: 1 });
	changes.patch('a', { add: { x: 2 }, remove: { x: '' } });
	changes.delete('b');
	throwsCode(() => changes.insert(1, { x: 1 }), 'WrongIdMode');
	changes.commit();
	db.updateSync();

	const r = db.query({ limit: 10, facets: [{ name: 'x', minCount: 1 }] });
	assert.deepEqual(r.keys, ['a']);
	assert.equal(values(r.panels[0]), '2:1');
});

test('closing the database closes its changes', (t) => {
	const db = facetdb.open({ path: tempPath(t) });
	const a = db.changes();
	const b = db.changes();
	const c = db.changes();
	b.close();
	a.insert(1, { x: 1 });
	db.close();
	throwsCode(() => a.commit(), 'Closed');
	throwsCode(() => c.insert(1, { x: 1 }), 'Closed');
	a.close();
	c.close();
});

test('errors', (t) => {
	const db = open(t, { sortFields: ['price'] });
	throwsCode(() => db.query({ limit: 1, sort: 'nope' }), 'UnknownSortField');
	assert.throws(() => db.query({ limit: 1, sort: 'nope' }), { name: 'FacetdbError', message: 'facetdb: UnknownSortField' });
	throwsCode(() => db.insert(1, { price: 'abc' }), 'InvalidSortValue');
	throwsCode(() => db.insert(1, { a: 'v'.repeat(70000) }), 'FacetTooLong');
});

test('invalid arguments', (t) => {
	const db = open(t);
	assert.throws(() => facetdb.open(), TypeError);
	assert.throws(() => facetdb.open({}), TypeError);
	assert.throws(() => facetdb.open({ path: tempPath(t), idMode: 'nope' }), TypeError);
	assert.throws(() => facetdb.open({ path: tempPath(t), sortFields: 'price' }), TypeError);
	assert.throws(() => facetdb.open({ path: tempPath(t), hierarchySep: '//' }), TypeError);
	assert.throws(() => db.insert(-1, { a: 'b' }), RangeError);
	assert.throws(() => db.insert(1.5, { a: 'b' }), RangeError);
	assert.throws(() => db.insert(2 ** 32, { a: 'b' }), RangeError);
	assert.throws(() => db.insert(null, { a: 'b' }), TypeError);
	assert.throws(() => db.insert(1, { a: {} }), TypeError);
	assert.throws(() => db.insert(1, { a: NaN }), TypeError);
	assert.throws(() => db.insert(1, [['a']]), TypeError);
	assert.throws(() => db.insert(1, 'a'), TypeError);
	assert.throws(() => db.insert(1, { a: 'b' }, 12), TypeError);
	assert.throws(() => db.patch(1), TypeError);
	assert.throws(() => db.query({ limit: -1 }), RangeError);
	assert.throws(() => db.query({ sort: 1 }), TypeError);
	assert.throws(() => db.query({ facets: [{}] }), TypeError);
	assert.throws(() => db.query({ clauses: 'a' }), TypeError);
	// nothing was queued
	db.updateSync();
	assert.equal(db.query().total, 0);
});

test('closed', (t) => {
	const db = facetdb.open(tempPath(t));
	db.close();
	db.close();
	throwsCode(() => db.insert(1, { a: 'b' }), 'Closed');
	throwsCode(() => db.updateSync(), 'Closed');
	throwsCode(() => db.query(), 'Closed');
	throwsCode(() => db.children('a'), 'Closed');
	throwsCode(() => db.changes(), 'Closed');
	return assert.rejects(db.update(), { code: 'Closed' });
});

test('isolated', (t) => {
	const file = tempPath(t);
	throwsCode(() => facetdb.open({ path: file, isolated: ['a*b'] }), 'InvalidIsolatedPattern');

	const db = facetdb.open({ path: file, hierarchySep: '/', isolated: ['fav:*'] });
	t.after(() => db.close());
	db.insert(1, { origin: 'china', 'fav:9001': 'tea/green' });
	db.insert(2, { origin: 'japan', 'fav:9001': 'tea/green' });
	db.insert(3, { origin: 'china' });
	db.updateSync();

	const r = db.query({ limit: 10, clauses: { 'fav:9001': 'tea', origin: 'china' } });
	assert.deepEqual(r.docs, [1]);
	throwsCode(() => db.query({ facets: ['fav:9001'] }), 'IsolatedFacet');
});

test('text', (t) => {
	const file = tempPath(t);
	throwsCode(() => facetdb.open({ path: file, hierarchySep: 'a', textFields: ['title'] }), 'InvalidHierarchySep');
	throwsCode(() => facetdb.open({ path: file, textFields: ['title'], sortFields: ['title'] }), 'InvalidTextFields');

	const db = facetdb.open({
		path: file,
		hierarchySep: '/',
		sortFields: ['price'],
		textFields: ['title'],
		textCategories: ['category'],
	});
	t.after(() => db.close());
	throwsCode(() => db.insert(9, { '': 'x' }), 'InvalidFacetName');
	db.insert(1, { title: 'Heineken Lager', category: 'alcohol/beer', price: 2 });
	db.insert(2, { title: 'Non-Alcoholic Beer', category: 'beverages/alcohol-free', price: 3 });
	db.insert(3, { title: 'Root Beer', category: 'beverages/soda', price: 1 });
	db.insert(4, { title: 'Chicken Noodle Soup', category: 'pantry/soup', price: 4 });
	db.insert(5, { title: 'Chicken Nuggets', category: 'frozen', price: 5 });
	db.updateSync();

	const expected = {
		alcohol: [1],
		beer: [1, 3, 2],
		'root beer': [3],
		'chiken soup': [4],
		'sans alcohol': [2],
		zero: [],
	};
	for (const [text, docs] of Object.entries(expected)) {
		const r = db.query({ text, limit: 10 });
		assert.deepEqual(r.docs, docs, text);
		assert.equal(r.partial, false, text);
	}

	let r = db.query({ text: 'chicken', sort: 'price', desc: true, limit: 10, facets: [{ name: 'category', minCount: 1 }] });
	assert.deepEqual(r.docs, [5, 4]);
	assert.equal(values(r.panels[0]), 'frozen:1 pantry:1+');

	r = db.query({ text: 'the', limit: 10 });
	assert.equal(r.total, 5);
	assert.equal(r.textIgnored, true);
	assert.equal(r.partial, false);
	assert.equal(db.query({ text: 'beer' }).textIgnored, false);

	const plain = open(t);
	throwsCode(() => plain.query({ text: 'beer' }), 'NoTextFields');

	r = db.query({ text: 'soup nuggets', limit: 10 });
	assert.equal(r.total, 2);
	assert.equal(r.partial, true);
});

// Whatever the cache size, an update's payloads replace the ones returned
// before it.
test('payload cache size', (t) => {
	for (const size of [undefined, 0, 1 << 20]) {
		const db = open(t, { payloadCacheSize: size });
		for (const want of ['one', 'two']) {
			db.insert(1, { color: 'red' }, want);
			db.updateSync();
			// twice: the second can come from the cache
			for (let i = 0; i < 2; i++) {
				const r = db.query({ limit: 10, payloads: true });
				assert.deepEqual(r.payloads.map((p) => p.toString()), [want]);
			}
		}
	}
	assert.throws(() => open(t, { payloadCacheSize: -1 }), TypeError);
	assert.throws(() => open(t, { payloadCacheSize: 1.5 }), TypeError);
});

test('payloads', (t) => {
	const db = open(t, { payloadMode: 'jsonChecked' });

	db.insert(1, { color: 'red' }, '{"id":1}');
	db.insert(2, { color: 'red' }, Buffer.from('{"id":2}'));
	db.insert(3, { color: 'blue' });
	throwsCode(() => db.insert(4, { color: 'red' }, '{nope'), 'InvalidJson');
	db.updateSync();

	let r = db.query({ limit: 10, payloads: true });
	assert.equal(r.payloads.length, 3);
	assert.ok(Buffer.isBuffer(r.payloads[0]));
	assert.deepEqual(r.payloads.map((p) => p && p.toString()), ['{"id":1}', '{"id":2}', null]);
	assert.deepEqual(JSON.parse(r.payloads[0]), { id: 1 });

	// none keeps it, empty removes it
	db.patch(1, { add: { color: 'blue' }, remove: { color: 'red' } });
	db.patch(2, { payload: '' });
	db.patch(3, { payload: new TextEncoder().encode('[3]') });
	db.updateSync();

	r = db.query({ limit: 10, payloads: true, json: true, facets: [{ name: 'color', minCount: 1 }] });
	assert.equal(
		r.json.toString(),
		'{"total":3,"generation":2,"partial":false,"text_ignored":false,"results":[{"id":1},null,[3]],' +
			'"facets":[{"name":"color","parent":"","values":[{"value":"blue","count":2,"has_children":false},{"value":"red","count":1,"has_children":false}]}]}',
	);

	r = db.query({ limit: 10, json: true });
	assert.ok(r.json.toString().includes('"results":[1,2,3]'));
	assert.equal(r.payloads, null);
});

test('payloads with keys', (t) => {
	const db = open(t, { idMode: 'mapped' });
	const payload = Buffer.from([0, 1, 2, 0xff]);
	// a view into a larger buffer
	const view = new Uint8Array(new Uint8Array([9, 9, 0, 1, 2, 0xff, 9, 9]).buffer, 2, 4);
	db.insert('a"b', { x: 1 }, payload);
	db.insert('c', { x: 1 }, view);
	db.updateSync();

	let r = db.query({ limit: 10, payloads: true });
	// in the order of the internal ids, not the keys'
	assert.deepEqual(r.keys.toSorted(), ['a"b', 'c']);
	assert.deepEqual(r.payloads, [payload, payload]);
	throwsCode(() => db.query({ limit: 10, payloads: true, json: true }), 'PayloadsNotJson');

	r = db.query({ limit: 10, json: true });
	assert.deepEqual(JSON.parse(r.json).results.toSorted(), ['a"b', 'c']);

	throwsCode(() => db.insert('big', { x: 1 }, Buffer.alloc(facetdb.MAX_PAYLOAD_LEN + 1)), 'PayloadTooLong');
});

test('unicode', (t) => {
	const db = open(t, { idMode: 'mapped' });
	db.insert('clé-日本', { 'catégorie': 'thé 🍵' });
	db.updateSync();
	const r = db.query({ limit: 10, clauses: { 'catégorie': 'thé 🍵' }, facets: ['catégorie'] });
	assert.deepEqual(r.keys, ['clé-日本']);
	assert.equal(values(r.panels[0]), 'thé 🍵:1');
});

test('async update', async (t) => {
	const db = facetdb.open({ path: tempPath(t), sortFields: ['price'] });
	const changes = db.changes();
	for (let i = 0; i < 2000; i++) {
		changes.insert(i, { n: i % 7, price: i });
	}
	changes.commit();

	const updating = db.update();
	assert.ok(updating instanceof Promise);
	// the database is in use
	throwsCode(() => db.close(), 'Busy');
	// queries still run, on the snapshot before
	assert.equal(db.query().total, 0);
	await updating;
	assert.equal(db.query().total, 2000);

	// updates are serialized
	db.insert(5000, { n: 1 });
	db.insert(5001, { n: 1 });
	await Promise.all([db.update(), db.update(), db.update()]);
	assert.equal(db.query().total, 2002);

	db.close();
	await assert.rejects(db.update(), { code: 'Closed' });
});

test('dispose', (t) => {
	const db = facetdb.open(tempPath(t));
	const changes = db.changes();
	changes[Symbol.dispose]();
	throwsCode(() => changes.commit(), 'Closed');
	db[Symbol.dispose]();
	throwsCode(() => db.query(), 'Closed');
});

test('collected without being closed', async (t) => {
	// Run with --expose-gc to exercise the finalizers.
	const file = tempPath(t);
	(() => {
		const db = facetdb.open(file);
		const changes = db.changes();
		changes.insert(1, { a: 'b' });
		db.insert(2, { a: 'b' });
	})();
	if (global.gc) {
		for (let i = 0; i < 5; i++) {
			global.gc();
			await new Promise((resolve) => setImmediate(resolve));
		}
	}
	const db = facetdb.open(file + '-other');
	db.close();
});
