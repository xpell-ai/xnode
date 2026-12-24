# PostgreSQL pinned-certificate renewal

A v4 restored store verifies the original source retirement record and the
source's immutable target selection before acquiring write ownership. The
original endpoint evidence includes the exact TLS trust configuration. The
optional `PostgreSQLConnectionOptions._tls._previous_ca_file` lets XNode verify
existing evidence after a same-key renewal of a pinned self-signed server
certificate.

Use `_tls._mode: "verify"` and set `_ca_file` to the current trust file. Set
`_previous_ca_file` to the exact original PEM bytes used to record that
endpoint. Retain the original public certificate separately. It may be
expired. XNode uses it only to reconstruct the existing endpoint fingerprint
and compare its public key with the peer on the authenticated TLS connection.
TLS validates the live peer and its hostname using the current trust file.

Use these settings independently for the restored target connection and for
the read-only source verification authority, as applicable. Renewal requires
the same host, port, database, schema, database and schema OIDs, store,
inventory and incarnation. All retirement, privilege, backup and
target-selection checks still apply. This compatibility path supports a
single original self-signed server certificate. A new server key, a changed
endpoint or store, an unavailable original PEM, or an original CA bundle
requires separate recovery review.

## Restarting an already selected target

1. Stop application writers before changing the connection configuration or
   package. Retain the existing backup and retirement evidence and keep the
   source retired.
2. Install the current certificate and its trust file through the existing
   PostgreSQL administration process. Configure each affected connection with
   the current trust file and the original PEM, then create a fresh runtime.
3. Run the existing source retirement and target admission verification.
   Start the selected target only after both verifications succeed. A failed
   verification leaves the target stopped.
4. Keep the original evidence PEM for future renewals. When returning to a
   prior valid trust file, use that file as current trust. For subsequent
   renewals, the original evidence PEM still points to the same original
   file.

This procedure requires no database migration or rewrite of retirement,
selection, backup or business records. A previously deployed version still
requires the exact TLS configuration recorded in its endpoint evidence. Use
of that version requires its original valid TLS configuration and unchanged
recovery records. If the original certificate has expired, keep writers
stopped until a compatible runtime is available.

## Native regression

The test `v4 pinned TLS renewal preserves legacy retirement and target selection
across restarts` runs in the marked, disposable PostgreSQL 17.12 qualification
fixture. Start the fixture with TLS enabled, `ssl_cert_file` set to
`certs/server.pem` and `ssl_key_file` set to `certs/server.key` in the parent
of its data directory. Set `XPELL_PG_TEST_TLS_RENEWAL=1` and run
`npm run test:postgresql` with the fixture's standard environment. The test
temporarily reconfigures the disposable server and restores its original
certificate and key on exit. It uses OpenSSL 3.5 or later to issue a short-lived
synthetic certificate and exercise a real expiration.
