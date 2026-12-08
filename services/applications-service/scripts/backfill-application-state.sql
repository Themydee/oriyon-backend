-- backfill-application-state.sql
--
-- Fills applications.state for existing rows by reading the free-text address.
-- Run it with psql on a COPY of the database first:
--
--   psql "$DATABASE_URL" -f backfill-application-state.sql
--
-- By default it is a DRY RUN: it ends with ROLLBACK, so nothing is saved.
-- After you've checked the reports, change the last line to COMMIT and run it again.
--
-- How a state is chosen (rows that already have a state are never touched):
--   1. last_segment:   the text after the last comma is a state ("..., Ibadan North, Oyo State").
--                      New-format addresses from /apply always end this way.
--   2. single_mention: no state at the end, but exactly one state name appears in the address.
--   3. ambiguous / no_match: nothing is written. These rows go on the manual-review list.
--
-- updated_at is deliberately left alone so the backfill doesn't look like a review action.
-- LGA is not backfilled: it can't be read reliably from old addresses.
-- The reports print addresses (personal data): don't save or share the output.

BEGIN;

CREATE TEMP TABLE state_patterns (key text PRIMARY KEY, pattern text NOT NULL) ON COMMIT DROP;

-- Keys must match utils/state.ts STATE_KEYS. \m and \M are word boundaries.
INSERT INTO state_patterns (key, pattern) VALUES
  ('abia',        '\mabia\M'),
  -- matches "abuja", "abuja (fct)", "fct", "f.c.t.", "fct abuja", "federal capital territory"
  ('abuja (fct)', '\mabuja\M(?:\s*\(\s*fct\s*\))?|\mf\.?\s?c\.?\s?t\M\.?(?:\s*\(?\s*abuja\s*\)?)?|\mfederal capital territory\M'),
  ('adamawa',     '\madamawa\M'),
  ('akwa ibom',   '\makwa[\s-]*ibom\M'),
  ('anambra',     '\manambra\M'),
  ('bauchi',      '\mbauchi\M'),
  ('bayelsa',     '\mbayelsa\M'),
  ('benue',       '\mbenue\M'),
  ('borno',       '\mborno\M'),
  ('cross river', '\mcross[\s-]*river\M'),
  ('delta',       '\mdelta\M'),
  ('ebonyi',      '\mebonyi\M'),
  ('edo',         '\medo\M'),
  ('ekiti',       '\mekiti\M'),
  ('enugu',       '\menugu\M'),
  ('gombe',       '\mgombe\M'),
  ('imo',         '\mimo\M'),
  ('jigawa',      '\mjigawa\M'),
  ('kaduna',      '\mkaduna\M'),
  ('kano',        '\mkano\M'),
  ('katsina',     '\mkatsina\M'),
  ('kebbi',       '\mkebbi\M'),
  ('kogi',        '\mkogi\M'),
  ('kwara',       '\mkwara\M'),
  ('lagos',       '\mlagos\M'),
  ('nasarawa',    '\mnass?arawa\M'),
  ('niger',       '\mniger\M'),
  ('ogun',        '\mogun\M'),
  ('ondo',        '\mondo\M'),
  ('osun',        '\mosun\M'),
  ('oyo',         '\moyo\M'),
  ('plateau',     '\mplateau\M'),
  ('rivers',      '\mrivers\M'),
  ('sokoto',      '\msokoto\M'),
  ('taraba',      '\mtaraba\M'),
  ('yobe',        '\myobe\M'),
  ('zamfara',     '\mzamfara\M');

CREATE TEMP TABLE state_backfill ON COMMIT DROP AS
WITH src AS (
  SELECT a.id, a.status, a.address,
         -- lower-case, and drop a trailing ", Nigeria"
         lower(regexp_replace(coalesce(a.address, ''), ',\s*nigeria\.?\s*$', '', 'i')) AS addr
  FROM applications a
  WHERE a.is_deleted = false
    AND a.state IS NULL
),
seg AS (
  SELECT src.*, trim(regexp_replace(addr, '^.*,', '')) AS last_seg
  FROM src
),
m AS (
  SELECT s.id,
         array_agg(p.key ORDER BY p.key)
           FILTER (WHERE s.last_seg ~ ('^(?:' || p.pattern || ')(?:\s+state)?\.?$')) AS last_keys,
         array_agg(p.key ORDER BY p.key)
           FILTER (WHERE s.addr ~ p.pattern) AS any_keys
  FROM seg s
  CROSS JOIN state_patterns p
  GROUP BY s.id
)
SELECT s.id, s.status, s.address, m.last_keys, m.any_keys,
       CASE
         WHEN cardinality(m.last_keys) = 1 THEN m.last_keys[1]
         WHEN cardinality(m.any_keys) = 1 THEN m.any_keys[1]
       END AS new_state,
       CASE
         WHEN cardinality(m.last_keys) = 1 THEN 'last_segment'
         WHEN cardinality(m.any_keys) = 1 THEN 'single_mention'
         WHEN coalesce(cardinality(m.any_keys), 0) = 0 THEN 'no_match'
         ELSE 'ambiguous'
       END AS method
FROM seg s
JOIN m USING (id);

-- ── Report 1: how many rows each rule handles, by status ──
SELECT method, status, count(*) AS rows
FROM state_backfill
GROUP BY method, status
ORDER BY method, status;

-- ── Report 2: rows matched by a single mention (less certain), for spot-checking ──
SELECT id, status, new_state, address
FROM state_backfill
WHERE method = 'single_mention'
ORDER BY (status = 'shortlisted') DESC, id
LIMIT 50;

-- ── Report 3: manual-review list (nothing will be written for these) ──
-- Fix each with PATCH /api/applications/:id { "state": "Oyo" } once patch 03 is deployed.
SELECT id, status, method, any_keys AS states_mentioned, address
FROM state_backfill
WHERE new_state IS NULL
ORDER BY (status = 'shortlisted') DESC, status, id;

-- ── The update ──
UPDATE applications a
SET state = b.new_state
FROM state_backfill b
WHERE a.id = b.id
  AND b.new_state IS NOT NULL
  AND a.state IS NULL;

-- ── Report 4: shortlisted applicants still without a state after the update ──
SELECT count(*) AS shortlisted_without_state
FROM applications
WHERE is_deleted = false AND status = 'shortlisted' AND state IS NULL;

-- DRY RUN. Change to COMMIT to save the update.
ROLLBACK;
