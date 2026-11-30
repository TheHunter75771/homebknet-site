/*
 * Every SQL statement the account-request API runs, in one place (schema: migrations/).
 *
 * The tests run these against an in-memory stand-in for D1 (test/helpers/fake-d1.mjs) that knows
 * exactly these statements, and test/sql.test.mjs runs the same statements against real SQLite
 * to prove the stand-in and the SQL agree. Change a statement here and both must follow.
 *
 * Parameters are numbered (?1, ?2, ...); D1 binds them in order.
 */

export const SQL = Object.freeze({
  // Read one client's counters for today.
  getCounter:
    'SELECT accepted, bad_codes FROM ip_counters WHERE hmac = ?1 AND day = ?2',

  // Count one wrong house code, but only while the client is under the limit. Returns the new
  // count, or no row when the client was already at the limit (so the caller answers 429).
  //   ?1 hmac, ?2 day, ?3 max wrong codes
  addBadCode:
    'INSERT INTO ip_counters (hmac, day, accepted, bad_codes) VALUES (?1, ?2, 0, 1) ' +
    'ON CONFLICT (hmac, day) DO UPDATE SET bad_codes = bad_codes + 1 WHERE bad_codes < ?3 ' +
    'RETURNING bad_codes',

  // Store a request only if the total pending count and this client's counters allow it. Runs in
  // one batch with countAccepted, so the check and the write are one transaction.
  //   ?1 id, ?2 name, ?3 username, ?4 contact, ?5 token_hash, ?6 pub_key, ?7 created_at,
  //   ?8 max pending, ?9 hmac, ?10 day, ?11 max accepted, ?12 max wrong codes
  insertRequest:
    'INSERT INTO requests (id, name, username, contact, token_hash, pub_key, state, created_at) ' +
    "SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7 " +
    "WHERE (SELECT COUNT(*) FROM requests WHERE state = 'pending') < ?8 " +
    'AND NOT EXISTS (SELECT 1 FROM ip_counters WHERE hmac = ?9 AND day = ?10 ' +
    'AND (accepted >= ?11 OR bad_codes >= ?12))',

  // Count the accepted request, only if insertRequest actually stored it (its id is fresh).
  //   ?1 hmac, ?2 day, ?3 id
  countAccepted:
    'INSERT INTO ip_counters (hmac, day, accepted, bad_codes) ' +
    'SELECT ?1, ?2, 1, 0 WHERE EXISTS (SELECT 1 FROM requests WHERE id = ?3) ' +
    'ON CONFLICT (hmac, day) DO UPDATE SET accepted = accepted + 1',

  // What the pickup page may see, plus the token hash to check against.
  getTicket:
    'SELECT token_hash, state, note, sealed, access FROM requests WHERE id = ?1',

  // The password was picked up: drop the ciphertext.   ?1 id, ?2 picked_up_at
  ackPickup:
    "UPDATE requests SET state = 'picked_up', sealed = NULL, picked_up_at = ?2 " +
    "WHERE id = ?1 AND state = 'approved'",

  // Admin list, newest first.
  listRequests:
    'SELECT id, name, username, contact, created_at, pub_key, state, answered_at, picked_up_at ' +
    'FROM requests ORDER BY created_at DESC, id DESC',

  //   ?1 id, ?2 sealed JSON, ?3 access, ?4 answered_at
  approve:
    "UPDATE requests SET state = 'approved', sealed = ?2, access = ?3, answered_at = ?4 " +
    "WHERE id = ?1 AND state = 'pending'",

  //   ?1 id, ?2 note or NULL, ?3 answered_at
  deny:
    "UPDATE requests SET state = 'denied', note = ?2, answered_at = ?3 " +
    "WHERE id = ?1 AND state = 'pending'",

  // After a failed approve/deny: does the row exist at all (404) or is it just not pending (409)?
  getState:
    'SELECT state FROM requests WHERE id = ?1',

  // Retention (daily cron).   ?1 cutoff in ms / UTC day
  deleteAnswered:
    'DELETE FROM requests WHERE answered_at IS NOT NULL AND answered_at < ?1',
  deleteStalePending:
    "DELETE FROM requests WHERE state = 'pending' AND created_at < ?1",
  deleteOldCounters:
    'DELETE FROM ip_counters WHERE day < ?1',
});
