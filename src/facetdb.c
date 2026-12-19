// The N-API addon behind index.js. index.js checks and normalizes what callers
// give it, so this only converts: every function takes plain values (numbers,
// strings, arrays of strings, Uint8Arrays) in a fixed order. Anything else is
// a TypeError, never a crash.
//
// It keeps no global state (the error class is instance data), so it can be
// loaded by several worker threads.
#define NAPI_VERSION 8
#include <node_api.h>

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#include <facetdb.h>

typedef struct {
	// index.js's FacetdbError, which takes an error's name
	napi_ref error;
} Addon;

typedef struct Changes Changes;

typedef struct {
	// NULL once closed
	facetdb_database *ptr;
	// The open ones. They must be freed before the database, so closing it
	// closes them.
	Changes *changes;
	// Updates running on the thread pool. The database can't be closed
	// meanwhile.
	uint32_t pending;
	// FACETDB_ID_RAW: results have docs, not keys
	bool raw;
} DB;

struct Changes {
	// NULL once closed
	facetdb_changes *ptr;
	// NULL once closed
	DB *db;
	Changes *prev;
	Changes *next;
};

static const napi_type_tag db_tag = {0x8d2f6a41c3b97e05, 0xa1c47f02e96b3d58};
static const napi_type_tag changes_tag = {0x3be0915d7ac264f8, 0x96d1c8a35f4e7b20};

static bool pending_exception(napi_env env) {
	bool pending = false;
	napi_is_exception_pending(env, &pending);
	return pending;
}

// A failed N-API call is an argument index.js didn't normalize, unless it
// already threw.
static bool ok(napi_env env, napi_status status) {
	if (status == napi_ok) {
		return true;
	}
	if (!pending_exception(env)) {
		napi_throw_type_error(env, NULL, "facetdb: invalid argument");
	}
	return false;
}

static napi_value make_error(napi_env env, const char *name) {
	Addon *addon = NULL;
	napi_value ctor, arg, err;
	if (napi_get_instance_data(env, (void **)&addon) != napi_ok || addon == NULL || addon->error == NULL) {
		return NULL;
	}
	if (napi_get_reference_value(env, addon->error, &ctor) != napi_ok || ctor == NULL) {
		return NULL;
	}
	if (napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &arg) != napi_ok) {
		return NULL;
	}
	if (napi_new_instance(env, ctor, 1, &arg, &err) != napi_ok) {
		return NULL;
	}
	return err;
}

static void throw_name(napi_env env, const char *name) {
	napi_value err = make_error(env, name);
	if (err != NULL) {
		napi_throw(env, err);
	} else if (!pending_exception(env)) {
		napi_throw_error(env, name, "facetdb error");
	}
}

static bool check(napi_env env, int rc) {
	if (rc == 0) {
		return true;
	}
	throw_name(env, facetdb_error_name(rc));
	return false;
}

// What one call passes to facetdb, which only reads its arguments during the
// call: everything is allocated here and freed together. Small calls fit in
// `first`, so they don't allocate.
//
// Must not be copied after call_init.
typedef union Block {
	union Block *next;
	max_align_t align;
} Block;

typedef struct {
	napi_env env;
	char *cur;
	char *end;
	Block *blocks;
	max_align_t first[256];
} Call;

static void call_init(Call *c, napi_env env) {
	c->env = env;
	c->cur = (char *)c->first;
	c->end = c->cur + sizeof(c->first);
	c->blocks = NULL;
}

static void call_free(Call *c) {
	Block *b = c->blocks;
	while (b != NULL) {
		Block *next = b->next;
		free(b);
		b = next;
	}
}

// Never NULL on success, even for 0 bytes: facetdb's arrays aren't optional.
static void *alloc(Call *c, size_t n) {
	const size_t a = sizeof(max_align_t);
	if (n > SIZE_MAX / 2) {
		throw_name(c->env, "OutOfMemory");
		return NULL;
	}
	n = n == 0 ? a : (n + a - 1) / a * a;
	if ((size_t)(c->end - c->cur) < n) {
		size_t size = n > 16384 ? n : 16384;
		Block *b = malloc(sizeof(Block) + size);
		if (b == NULL) {
			throw_name(c->env, "OutOfMemory");
			return NULL;
		}
		b->next = c->blocks;
		c->blocks = b;
		c->cur = (char *)(b + 1);
		c->end = c->cur + size;
	}
	void *p = c->cur;
	c->cur += n;
	return p;
}

static void *alloc_array(Call *c, size_t n, size_t size) {
	if (size != 0 && n > SIZE_MAX / 2 / size) {
		throw_name(c->env, "OutOfMemory");
		return NULL;
	}
	return alloc(c, n * size);
}

static bool get_string(Call *c, napi_value v, facetdb_string *out) {
	size_t len = 0;
	if (!ok(c->env, napi_get_value_string_utf8(c->env, v, NULL, 0, &len))) {
		return false;
	}
	out->len = 0;
	out->ptr = NULL;
	if (len == 0) {
		return true;
	}
	if (len > UINT32_MAX) {
		napi_throw_range_error(c->env, NULL, "facetdb: string too long");
		return false;
	}
	char *buf = alloc(c, len + 1);
	if (buf == NULL) {
		return false;
	}
	if (!ok(c->env, napi_get_value_string_utf8(c->env, v, buf, len + 1, &len))) {
		return false;
	}
	out->len = (uint32_t)len;
	out->ptr = buf;
	return true;
}

// `from` skips the array's first elements.
static bool get_strings(Call *c, napi_value v, uint32_t from, const facetdb_string **out, uint32_t *out_len) {
	uint32_t len = 0;
	if (!ok(c->env, napi_get_array_length(c->env, v, &len))) {
		return false;
	}
	if (len < from) {
		return ok(c->env, napi_invalid_arg);
	}
	facetdb_string *strings = alloc_array(c, len - from, sizeof(facetdb_string));
	if (strings == NULL) {
		return false;
	}
	for (uint32_t i = from; i < len; i++) {
		napi_value e;
		if (!ok(c->env, napi_get_element(c->env, v, i, &e)) || !get_string(c, e, &strings[i - from])) {
			return false;
		}
	}
	*out = strings;
	*out_len = len - from;
	return true;
}

// [name, value, name, value, ...]
static bool get_facets(Call *c, napi_value v, const facetdb_facet **out, uint32_t *out_len) {
	const facetdb_string *strings;
	uint32_t len;
	if (!get_strings(c, v, 0, &strings, &len)) {
		return false;
	}
	if (len % 2 != 0) {
		return ok(c->env, napi_invalid_arg);
	}
	// a facetdb_facet is two facetdb_strings
	*out = (const facetdb_facet *)strings;
	*out_len = len / 2;
	return true;
}

// A Uint8Array, passed as it is (it can be big), or null: *out is then NULL.
static bool get_payload(Call *c, napi_value v, facetdb_string *payload, const facetdb_string **out) {
	napi_valuetype type;
	if (!ok(c->env, napi_typeof(c->env, v, &type))) {
		return false;
	}
	if (type == napi_undefined || type == napi_null) {
		*out = NULL;
		return true;
	}
	napi_typedarray_type array_type;
	size_t len = 0;
	void *data = NULL;
	if (!ok(c->env, napi_get_typedarray_info(c->env, v, &array_type, &len, &data, NULL, NULL))) {
		return false;
	}
	if (array_type != napi_uint8_array) {
		return ok(c->env, napi_invalid_arg);
	}
	if (len > FACETDB_MAX_PAYLOAD_LEN) {
		throw_name(c->env, "PayloadTooLong");
		return false;
	}
	payload->len = (uint32_t)len;
	payload->ptr = len == 0 ? NULL : data;
	*out = payload;
	return true;
}

// A number is an id, a string is a key.
typedef struct {
	bool is_key;
	uint32_t id;
	facetdb_string key;
} Id;

static bool get_id(Call *c, napi_value v, Id *out) {
	napi_valuetype type;
	if (!ok(c->env, napi_typeof(c->env, v, &type))) {
		return false;
	}
	if (type == napi_number) {
		out->is_key = false;
		return ok(c->env, napi_get_value_uint32(c->env, v, &out->id));
	}
	out->is_key = true;
	return get_string(c, v, &out->key);
}

static bool get_u32(napi_env env, napi_value v, uint32_t *out) {
	return ok(env, napi_get_value_uint32(env, v, out));
}

static bool get_bool(napi_env env, napi_value v, bool *out) {
	return ok(env, napi_get_value_bool(env, v, out));
}

static void *unwrap(napi_env env, napi_value v, const napi_type_tag *tag) {
	bool tagged = false;
	void *data = NULL;
	if (napi_check_object_type_tag(env, v, tag, &tagged) != napi_ok || !tagged) {
		return NULL;
	}
	if (napi_get_value_external(env, v, &data) != napi_ok) {
		return NULL;
	}
	return data;
}

static DB *get_db(napi_env env, napi_value v) {
	DB *db = unwrap(env, v, &db_tag);
	if (db == NULL) {
		ok(env, napi_invalid_arg);
		return NULL;
	}
	if (db->ptr == NULL) {
		throw_name(env, "Closed");
		return NULL;
	}
	return db;
}

// What a change is queued on: a database, or one of its Changes.
typedef struct {
	facetdb_database *db;
	facetdb_changes *changes;
} Target;

static bool get_target(napi_env env, napi_value v, Target *out) {
	out->db = NULL;
	out->changes = NULL;
	DB *db = unwrap(env, v, &db_tag);
	if (db != NULL) {
		out->db = db->ptr;
	} else {
		Changes *changes = unwrap(env, v, &changes_tag);
		if (changes == NULL) {
			return ok(env, napi_invalid_arg);
		}
		out->changes = changes->ptr;
	}
	if (out->db == NULL && out->changes == NULL) {
		throw_name(env, "Closed");
		return false;
	}
	return true;
}

static void changes_close(Changes *changes) {
	if (changes->ptr == NULL) {
		return;
	}
	facetdb_changes_free(changes->ptr);
	changes->ptr = NULL;

	DB *db = changes->db;
	if (changes->prev != NULL) {
		changes->prev->next = changes->next;
	} else {
		db->changes = changes->next;
	}
	if (changes->next != NULL) {
		changes->next->prev = changes->prev;
	}
	changes->db = NULL;
	changes->prev = NULL;
	changes->next = NULL;
}

static void db_close(DB *db) {
	if (db->ptr == NULL) {
		return;
	}
	while (db->changes != NULL) {
		changes_close(db->changes);
	}
	facetdb_close(db->ptr);
	db->ptr = NULL;
}

static void db_finalize(napi_env env, void *data, void *hint) {
	(void)env;
	(void)hint;
	DB *db = data;
	if (db->pending > 0) {
		// Only when the environment is torn down under a running update, which
		// is still using the database: leaked.
		return;
	}
	db_close(db);
	free(db);
}

static void changes_finalize(napi_env env, void *data, void *hint) {
	(void)env;
	(void)hint;
	changes_close(data);
	free(data);
}

#define ARGS(n) \
	napi_value argv[n]; \
	size_t argc = n; \
	if (!ok(env, napi_get_cb_info(env, info, &argc, argv, NULL, NULL))) return NULL

// init(FacetdbError)
static napi_value fdb_init(napi_env env, napi_callback_info info) {
	ARGS(1);
	Addon *addon = NULL;
	if (!ok(env, napi_get_instance_data(env, (void **)&addon)) || addon == NULL) {
		return NULL;
	}
	if (addon->error == NULL) {
		ok(env, napi_create_reference(env, argv[0], 1, &addon->error));
	}
	return NULL;
}

// open(path, hierarchySep, sortFields, isolated, textFields, textCategories,
// textAttributes, idMode, sync, payloadMode, payloadCacheSize)
static napi_value fdb_open(napi_env env, napi_callback_info info) {
	ARGS(11);
	Call c;
	call_init(&c, env);

	napi_value result = NULL;
	facetdb_config config = {0};
	facetdb_string path;
	uint32_t sep, id_mode, sync, payload_mode;
	if (!get_string(&c, argv[0], &path) ||
		!get_u32(env, argv[1], &sep) ||
		!get_strings(&c, argv[2], 0, &config.sort_fields, &config.sort_fields_len) ||
		!get_strings(&c, argv[3], 0, &config.isolated, &config.isolated_len) ||
		!get_strings(&c, argv[4], 0, &config.text_fields, &config.text_fields_len) ||
		!get_strings(&c, argv[5], 0, &config.text_categories, &config.text_categories_len) ||
		!get_strings(&c, argv[6], 0, &config.text_attributes, &config.text_attributes_len) ||
		!get_u32(env, argv[7], &id_mode) ||
		!get_u32(env, argv[8], &sync) ||
		!get_u32(env, argv[9], &payload_mode) ||
		!ok(env, napi_get_value_int64(env, argv[10], &config.payload_cache_size))) {
		goto done;
	}
	config.db_path = path;
	config.hierarchy_sep = (char)sep;
	config.id_mode = (uint8_t)id_mode;
	config.sync = (uint8_t)sync;
	config.payload_mode = (uint8_t)payload_mode;

	DB *db = calloc(1, sizeof(DB));
	if (db == NULL) {
		throw_name(env, "OutOfMemory");
		goto done;
	}
	db->raw = id_mode == FACETDB_ID_RAW;
	if (!check(env, facetdb_open(&config, &db->ptr))) {
		free(db);
		goto done;
	}
	if (!ok(env, napi_create_external(env, db, db_finalize, NULL, &result))) {
		db_close(db);
		free(db);
		result = NULL;
		goto done;
	}
	// From here the finalizer owns it.
	if (!ok(env, napi_type_tag_object(env, result, &db_tag))) {
		db_close(db);
		result = NULL;
	}

done:
	call_free(&c);
	return result;
}

// close(db)
static napi_value fdb_close(napi_env env, napi_callback_info info) {
	ARGS(1);
	DB *db = unwrap(env, argv[0], &db_tag);
	if (db == NULL) {
		ok(env, napi_invalid_arg);
		return NULL;
	}
	if (db->pending > 0) {
		throw_name(env, "Busy");
		return NULL;
	}
	db_close(db);
	return NULL;
}

// insert(target, id, facets, payload)
static napi_value fdb_insert(napi_env env, napi_callback_info info) {
	ARGS(4);
	Call c;
	call_init(&c, env);

	Target t;
	Id id;
	const facetdb_facet *facets;
	uint32_t len;
	facetdb_string payload;
	const facetdb_string *p;
	if (get_target(env, argv[0], &t) && get_id(&c, argv[1], &id) && get_facets(&c, argv[2], &facets, &len) &&
		get_payload(&c, argv[3], &payload, &p)) {
		int rc;
		if (t.changes != NULL) {
			rc = id.is_key ? facetdb_changes_insert_key(t.changes, id.key, facets, len, p)
						   : facetdb_changes_insert(t.changes, id.id, facets, len, p);
		} else {
			rc = id.is_key ? facetdb_insert_key(t.db, id.key, facets, len, p)
						   : facetdb_insert(t.db, id.id, facets, len, p);
		}
		check(env, rc);
	}
	call_free(&c);
	return NULL;
}

// patch(target, id, add, remove, payload)
static napi_value fdb_patch(napi_env env, napi_callback_info info) {
	ARGS(5);
	Call c;
	call_init(&c, env);

	Target t;
	Id id;
	const facetdb_facet *add, *remove;
	uint32_t add_len, remove_len;
	facetdb_string payload;
	const facetdb_string *p;
	if (get_target(env, argv[0], &t) && get_id(&c, argv[1], &id) && get_facets(&c, argv[2], &add, &add_len) &&
		get_facets(&c, argv[3], &remove, &remove_len) && get_payload(&c, argv[4], &payload, &p)) {
		int rc;
		if (t.changes != NULL) {
			rc = id.is_key ? facetdb_changes_patch_key(t.changes, id.key, add, add_len, remove, remove_len, p)
						   : facetdb_changes_patch(t.changes, id.id, add, add_len, remove, remove_len, p);
		} else {
			rc = id.is_key ? facetdb_patch_key(t.db, id.key, add, add_len, remove, remove_len, p)
						   : facetdb_patch(t.db, id.id, add, add_len, remove, remove_len, p);
		}
		check(env, rc);
	}
	call_free(&c);
	return NULL;
}

// delete(target, id)
static napi_value fdb_delete(napi_env env, napi_callback_info info) {
	ARGS(2);
	Call c;
	call_init(&c, env);

	Target t;
	Id id;
	if (get_target(env, argv[0], &t) && get_id(&c, argv[1], &id)) {
		int rc;
		if (t.changes != NULL) {
			rc = id.is_key ? facetdb_changes_delete_key(t.changes, id.key) : facetdb_changes_delete(t.changes, id.id);
		} else {
			rc = id.is_key ? facetdb_delete_key(t.db, id.key) : facetdb_delete(t.db, id.id);
		}
		check(env, rc);
	}
	call_free(&c);
	return NULL;
}

// changes(db)
static napi_value fdb_changes(napi_env env, napi_callback_info info) {
	ARGS(1);
	DB *db = get_db(env, argv[0]);
	if (db == NULL) {
		return NULL;
	}
	Changes *changes = calloc(1, sizeof(Changes));
	if (changes == NULL) {
		throw_name(env, "OutOfMemory");
		return NULL;
	}
	if (!check(env, facetdb_changes_new(db->ptr, &changes->ptr))) {
		free(changes);
		return NULL;
	}
	changes->db = db;
	changes->next = db->changes;
	if (db->changes != NULL) {
		db->changes->prev = changes;
	}
	db->changes = changes;

	napi_value result;
	if (!ok(env, napi_create_external(env, changes, changes_finalize, NULL, &result))) {
		changes_close(changes);
		free(changes);
		return NULL;
	}
	if (!ok(env, napi_type_tag_object(env, result, &changes_tag))) {
		changes_close(changes);
		return NULL;
	}
	return result;
}

// changesCommit(changes)
static napi_value fdb_changes_commit(napi_env env, napi_callback_info info) {
	ARGS(1);
	Changes *changes = unwrap(env, argv[0], &changes_tag);
	if (changes == NULL) {
		ok(env, napi_invalid_arg);
	} else if (changes->ptr == NULL) {
		throw_name(env, "Closed");
	} else {
		check(env, facetdb_changes_commit(changes->ptr));
	}
	return NULL;
}

// changesClose(changes)
static napi_value fdb_changes_close(napi_env env, napi_callback_info info) {
	ARGS(1);
	Changes *changes = unwrap(env, argv[0], &changes_tag);
	if (changes == NULL) {
		ok(env, napi_invalid_arg);
	} else {
		changes_close(changes);
	}
	return NULL;
}

// updateSync(db)
static napi_value fdb_update_sync(napi_env env, napi_callback_info info) {
	ARGS(1);
	DB *db = get_db(env, argv[0]);
	if (db != NULL) {
		check(env, facetdb_update(db->ptr));
	}
	return NULL;
}

typedef struct {
	DB *db;
	// keeps the database from being collected, and so closed, meanwhile
	napi_ref ref;
	napi_deferred deferred;
	napi_async_work work;
	int rc;
} Update;

static void update_execute(napi_env env, void *data) {
	(void)env;
	Update *update = data;
	update->rc = facetdb_update(update->db->ptr);
}

static void update_complete(napi_env env, napi_status status, void *data) {
	Update *update = data;
	update->db->pending -= 1;
	if (status == napi_ok && update->rc == 0) {
		napi_value undefined;
		napi_get_undefined(env, &undefined);
		napi_resolve_deferred(env, update->deferred, undefined);
	} else {
		napi_value err = make_error(env, status == napi_ok ? facetdb_error_name(update->rc) : "Cancelled");
		if (err == NULL) {
			napi_get_undefined(env, &err);
		}
		napi_reject_deferred(env, update->deferred, err);
	}
	napi_delete_reference(env, update->ref);
	napi_delete_async_work(env, update->work);
	free(update);
}

// update(db): a promise. The update runs on the thread pool.
static napi_value fdb_update(napi_env env, napi_callback_info info) {
	ARGS(1);
	DB *db = get_db(env, argv[0]);
	if (db == NULL) {
		return NULL;
	}
	Update *update = calloc(1, sizeof(Update));
	if (update == NULL) {
		throw_name(env, "OutOfMemory");
		return NULL;
	}
	update->db = db;

	napi_value promise, name;
	if (!ok(env, napi_create_reference(env, argv[0], 1, &update->ref))) {
		free(update);
		return NULL;
	}
	if (!ok(env, napi_create_string_utf8(env, "facetdb.update", NAPI_AUTO_LENGTH, &name)) ||
		!ok(env, napi_create_promise(env, &update->deferred, &promise)) ||
		!ok(env, napi_create_async_work(env, NULL, name, update_execute, update_complete, update, &update->work))) {
		napi_delete_reference(env, update->ref);
		free(update);
		return NULL;
	}
	if (!ok(env, napi_queue_async_work(env, update->work))) {
		napi_delete_async_work(env, update->work);
		napi_delete_reference(env, update->ref);
		free(update);
		return NULL;
	}
	db->pending += 1;
	return promise;
}

static napi_status make_string(napi_env env, facetdb_string s, napi_value *out) {
	return napi_create_string_utf8(env, s.len == 0 ? "" : s.ptr, s.len, out);
}

#define NAPI(call) \
	do { \
		napi_status napi_status_ = (call); \
		if (napi_status_ != napi_ok) return napi_status_; \
	} while (0)

static napi_status make_panels(napi_env env, const facetdb_result *r, napi_value *out) {
	NAPI(napi_create_array_with_length(env, r->panels_len, out));
	for (uint32_t i = 0; i < r->panels_len; i++) {
		const facetdb_panel *p = &r->panels[i];
		napi_value panel, name, parent, values;
		NAPI(napi_create_object(env, &panel));
		NAPI(make_string(env, p->name, &name));
		NAPI(make_string(env, p->parent, &parent));
		NAPI(napi_create_array_with_length(env, p->values_len, &values));
		for (uint32_t j = 0; j < p->values_len; j++) {
			const facetdb_value *v = &p->values[j];
			napi_value entry, value, count, has_children;
			NAPI(napi_create_object(env, &entry));
			NAPI(make_string(env, v->value, &value));
			NAPI(napi_create_uint32(env, v->count, &count));
			NAPI(napi_get_boolean(env, v->has_children != 0, &has_children));
			NAPI(napi_set_named_property(env, entry, "value", value));
			NAPI(napi_set_named_property(env, entry, "count", count));
			NAPI(napi_set_named_property(env, entry, "hasChildren", has_children));
			NAPI(napi_set_element(env, values, j, entry));
		}
		NAPI(napi_set_named_property(env, panel, "name", name));
		NAPI(napi_set_named_property(env, panel, "parent", parent));
		NAPI(napi_set_named_property(env, panel, "values", values));
		NAPI(napi_set_element(env, *out, i, panel));
	}
	return napi_ok;
}

// Everything is copied, so the result can be freed (and its snapshot
// released) as soon as the query returns.
static napi_status make_result(napi_env env, const DB *db, const facetdb_result *r, bool payloads, bool json, napi_value *out) {
	napi_value null, v;
	NAPI(napi_get_null(env, &null));
	NAPI(napi_create_object(env, out));

	NAPI(napi_create_uint32(env, r->total, &v));
	NAPI(napi_set_named_property(env, *out, "total", v));
	NAPI(napi_create_int64(env, (int64_t)r->generation, &v));
	NAPI(napi_set_named_property(env, *out, "generation", v));

	napi_value docs = null, keys = null;
	if (db->raw) {
		NAPI(napi_create_array_with_length(env, r->docs_len, &docs));
		for (uint32_t i = 0; i < r->docs_len; i++) {
			NAPI(napi_create_uint32(env, r->docs[i], &v));
			NAPI(napi_set_element(env, docs, i, v));
		}
	} else {
		NAPI(napi_create_array_with_length(env, r->keys_len, &keys));
		for (uint32_t i = 0; i < r->keys_len; i++) {
			NAPI(make_string(env, r->keys[i], &v));
			NAPI(napi_set_element(env, keys, i, v));
		}
	}
	NAPI(napi_set_named_property(env, *out, "docs", docs));
	NAPI(napi_set_named_property(env, *out, "keys", keys));

	NAPI(make_panels(env, r, &v));
	NAPI(napi_set_named_property(env, *out, "panels", v));
	NAPI(napi_get_boolean(env, r->partial != 0, &v));
	NAPI(napi_set_named_property(env, *out, "partial", v));
	NAPI(napi_get_boolean(env, r->text_ignored != 0, &v));
	NAPI(napi_set_named_property(env, *out, "textIgnored", v));

	napi_value list = null;
	if (payloads) {
		NAPI(napi_create_array_with_length(env, r->payloads_len, &list));
		for (uint32_t i = 0; i < r->payloads_len; i++) {
			v = null;
			if (r->payloads[i].len > 0) {
				NAPI(napi_create_buffer_copy(env, r->payloads[i].len, r->payloads[i].ptr, NULL, &v));
			}
			NAPI(napi_set_element(env, list, i, v));
		}
	}
	NAPI(napi_set_named_property(env, *out, "payloads", list));

	v = null;
	if (json) {
		NAPI(napi_create_buffer_copy(env, r->json.len, r->json.ptr, NULL, &v));
	}
	NAPI(napi_set_named_property(env, *out, "json", v));
	return napi_ok;
}

// [[name, value, ...], ...]
static bool get_clauses(Call *c, napi_value v, const facetdb_clause **out, uint32_t *out_len) {
	uint32_t len = 0;
	if (!ok(c->env, napi_get_array_length(c->env, v, &len))) {
		return false;
	}
	facetdb_clause *clauses = alloc_array(c, len, sizeof(facetdb_clause));
	if (clauses == NULL) {
		return false;
	}
	for (uint32_t i = 0; i < len; i++) {
		napi_value e, name;
		if (!ok(c->env, napi_get_element(c->env, v, i, &e)) ||
			!ok(c->env, napi_get_element(c->env, e, 0, &name)) ||
			!get_string(c, name, &clauses[i].name) ||
			!get_strings(c, e, 1, &clauses[i].values, &clauses[i].values_len)) {
			return false;
		}
	}
	*out = clauses;
	*out_len = len;
	return true;
}

// [[name, parent, limit, minCount, byCount, conjunctive], ...]
static bool get_requests(Call *c, napi_value v, const facetdb_facet_request **out, uint32_t *out_len) {
	napi_env env = c->env;
	uint32_t len = 0;
	if (!ok(env, napi_get_array_length(env, v, &len))) {
		return false;
	}
	facetdb_facet_request *requests = alloc_array(c, len, sizeof(facetdb_facet_request));
	if (requests == NULL) {
		return false;
	}
	for (uint32_t i = 0; i < len; i++) {
		napi_value e, f[6];
		if (!ok(env, napi_get_element(env, v, i, &e))) {
			return false;
		}
		for (uint32_t j = 0; j < 6; j++) {
			if (!ok(env, napi_get_element(env, e, j, &f[j]))) {
				return false;
			}
		}
		facetdb_facet_request *r = &requests[i];
		bool by_count, conjunctive;
		if (!get_string(c, f[0], &r->name) || !get_string(c, f[1], &r->parent) || !get_u32(env, f[2], &r->limit) ||
			!get_u32(env, f[3], &r->min_count) || !get_bool(env, f[4], &by_count) || !get_bool(env, f[5], &conjunctive)) {
			return false;
		}
		r->order = by_count ? FACETDB_ORDER_COUNT : FACETDB_ORDER_NAME;
		r->conjunctive = conjunctive ? 1 : 0;
	}
	*out = requests;
	*out_len = len;
	return true;
}

// query(db, limit, offset, sort, desc, clauses, facets, text, payloads, json)
static napi_value fdb_query(napi_env env, napi_callback_info info) {
	ARGS(10);
	DB *db = get_db(env, argv[0]);
	if (db == NULL) {
		return NULL;
	}
	Call c;
	call_init(&c, env);

	napi_value result = NULL;
	facetdb_query q = {0};
	bool desc, payloads, json;
	if (!get_u32(env, argv[1], &q.limit) ||
		!get_u32(env, argv[2], &q.offset) ||
		!get_string(&c, argv[3], &q.sort_field) ||
		!get_bool(env, argv[4], &desc) ||
		!get_clauses(&c, argv[5], &q.clauses, &q.clauses_len) ||
		!get_requests(&c, argv[6], &q.facets, &q.facets_len) ||
		!get_string(&c, argv[7], &q.text) ||
		!get_bool(env, argv[8], &payloads) ||
		!get_bool(env, argv[9], &json)) {
		goto done;
	}
	q.sort_desc = desc ? 1 : 0;
	q.results = payloads ? FACETDB_RESULTS_PAYLOADS : FACETDB_RESULTS_IDS;
	q.format = json ? FACETDB_FORMAT_JSON : FACETDB_FORMAT_STRUCT;

	facetdb_result r;
	if (!check(env, facetdb_query_run(db->ptr, &q, &r))) {
		goto done;
	}
	if (!ok(env, make_result(env, db, &r, payloads, json, &result))) {
		result = NULL;
	}
	facetdb_result_free(&r);

done:
	call_free(&c);
	return result;
}

static napi_status make_children(napi_env env, const facetdb_children_result *r, napi_value *out) {
	NAPI(napi_create_array_with_length(env, r->len, out));
	for (uint32_t i = 0; i < r->len; i++) {
		const facetdb_child *child = &r->children[i];
		napi_value entry, name, value, count;
		NAPI(napi_create_object(env, &entry));
		NAPI(make_string(env, child->name, &name));
		NAPI(make_string(env, child->value, &value));
		NAPI(napi_create_int64(env, (int64_t)child->count, &count));
		NAPI(napi_set_named_property(env, entry, "name", name));
		NAPI(napi_set_named_property(env, entry, "value", value));
		NAPI(napi_set_named_property(env, entry, "count", count));
		NAPI(napi_set_element(env, *out, i, entry));
	}
	return napi_ok;
}

// children(db, name, value)
static napi_value fdb_children(napi_env env, napi_callback_info info) {
	ARGS(3);
	DB *db = get_db(env, argv[0]);
	if (db == NULL) {
		return NULL;
	}
	Call c;
	call_init(&c, env);

	napi_value result = NULL;
	facetdb_string name, value;
	facetdb_children_result r;
	if (get_string(&c, argv[1], &name) && get_string(&c, argv[2], &value) &&
		check(env, facetdb_children(db->ptr, name, value, &r))) {
		if (!ok(env, make_children(env, &r, &result))) {
			result = NULL;
		}
		facetdb_children_free(&r);
	}
	call_free(&c);
	return result;
}

static void addon_finalize(napi_env env, void *data, void *hint) {
	(void)env;
	(void)hint;
	free(data);
}

#define FN(name, fn) {name, NULL, fn, NULL, NULL, NULL, napi_default, NULL}

NAPI_MODULE_INIT() {
	Addon *addon = calloc(1, sizeof(Addon));
	if (addon == NULL || napi_set_instance_data(env, addon, addon_finalize, NULL) != napi_ok) {
		free(addon);
		napi_throw_error(env, NULL, "facetdb: out of memory");
		return NULL;
	}
	const napi_property_descriptor properties[] = {
		FN("init", fdb_init),
		FN("open", fdb_open),
		FN("close", fdb_close),
		FN("insert", fdb_insert),
		FN("patch", fdb_patch),
		FN("delete", fdb_delete),
		FN("changes", fdb_changes),
		FN("changesCommit", fdb_changes_commit),
		FN("changesClose", fdb_changes_close),
		FN("update", fdb_update),
		FN("updateSync", fdb_update_sync),
		FN("query", fdb_query),
		FN("children", fdb_children),
	};
	if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) {
		return NULL;
	}
	return exports;
}
