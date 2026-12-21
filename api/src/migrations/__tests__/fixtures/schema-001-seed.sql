-- Representative data for a database at migration 001 (initial_schema).
-- The upgrade test (#1200) loads this, runs every later migration, and checks
-- that each row and value below survives. Keep it to columns 001 created.
-- Values cover the awkward cases: every status, NULLs, unicode, quotes,
-- large amounts, and timestamps spread across months and years (epoch ms).

INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, fee_bps, explorer_url, created_at, updated_at) VALUES
  ('tx-0001', 'a1f0000000000000000000000000000000000000000000000000000000000001', 'success', 'GAAAASOURCE1', 'CAAAATARGET1', 'CTOKENUSDC', '1000000',              30, 'https://stellar.expert/explorer/testnet/tx/a1f0001', 1704067200000, 1704067260000),
  ('tx-0002', 'a1f0000000000000000000000000000000000000000000000000000000000002', 'pending', 'GAAAASOURCE1', 'CAAAATARGET2', 'CTOKENUSDC', '250',                  30, NULL,                                               1706745600000, 1706745600000),
  ('tx-0003', 'a1f0000000000000000000000000000000000000000000000000000000000003', 'failed',  'GAAAASOURCE2', 'CAAAATARGET1', 'CTOKENXLM',  '922337203685477580700', 0, NULL,                                             1735689600000, 1735689660000),
  ('tx-0004', 'a1f0000000000000000000000000000000000000000000000000000000000004', 'success', 'GAAAASOURCE3', 'CAAAATARGET3', 'CTOKENUSDC', '1',                    100, 'https://example.test/tx?id=4&q=''quoted''',      1764547200000, 1764547200500),
  ('tx-0005', 'a1f0000000000000000000000000000000000000000000000000000000000005', 'success', 'GAAAASOURCE3', 'CAAAATARGET1', 'CTOKENEURC', '42',                   30, NULL,                                               1766275200000, 1766275200000);

INSERT INTO webhook_registrations (id, url, secret, events, active, created_at) VALUES
  ('wh-0001', 'https://hooks.example.test/one',   'whsec_seed_one',   '{transaction.success,transaction.failed}', TRUE,  '2024-01-01T00:00:00Z'),
  ('wh-0002', 'https://hooks.example.test/two?x=é', 'whsec_seed_two', '{}',                                      FALSE, '2025-06-30T23:59:59Z');

INSERT INTO webhook_delivery_log (id, registration_id, event, status, attempts, response_status, error, created_at) VALUES
  ('dl-0001', 'wh-0001', 'transaction.success', 'delivered', 1, 200,  NULL,               '2024-01-01T00:00:05Z'),
  ('dl-0002', 'wh-0001', 'transaction.failed',  'failed',    3, 503,  'upstream 503 ✗',   '2024-02-01T00:00:05Z');

INSERT INTO webhook_dlq (id, registration_id, event, payload, attempts, last_error, created_at) VALUES
  ('dlq-0001', 'wh-0001', 'transaction.failed', '{"txId": "tx-0003", "amount": "922337203685477580700", "nested": {"ok": false}}', 3, 'timeout', '2024-02-01T00:10:00Z');
