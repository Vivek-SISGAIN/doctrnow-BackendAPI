-- Run only against a disposable database. All objects are session-local.
CREATE TEMP TABLE slots AS SELECT i::text id, timestamp '2025-01-01' + i * interval '1 minute' AS "startTime" FROM generate_series(1,100000) i;
ALTER TABLE slots ADD PRIMARY KEY(id);
CREATE TEMP TABLE appointments AS SELECT 'p'||(i%10000) AS "patientId", 'H1'::text AS "hospitalId",i::text AS "slotId",'COMPLETED'::text status FROM generate_series(1,100000) i;
CREATE INDEX ON appointments("patientId"); CREATE INDEX ON appointments("hospitalId"); CREATE INDEX ON appointments("slotId"); CREATE INDEX ON appointments(status); CREATE INDEX ON slots("startTime");
ANALYZE appointments; ANALYZE slots;
CREATE TEMP TABLE candidates AS SELECT 'p'||i AS pid FROM generate_series(1,100) i;
ANALYZE candidates;
EXPLAIN (ANALYZE,BUFFERS) SELECT p.pid, EXISTS(SELECT 1 FROM appointments h JOIN slots hs ON hs.id=h."slotId" WHERE h."hospitalId"='H1' AND h."patientId"=p.pid AND h.status='COMPLETED' AND hs."startTime"<timestamp '2026-02-01') FROM candidates p;
EXPLAIN (ANALYZE,BUFFERS) SELECT p.pid,h.first FROM candidates p JOIN (SELECT a."patientId",MIN(s."startTime") first FROM appointments a JOIN slots s ON s.id=a."slotId" WHERE a."hospitalId"='H1' AND a.status='COMPLETED' GROUP BY a."patientId") h ON h."patientId"=p.pid;
INSERT INTO candidates SELECT 'p'||i FROM generate_series(101,9999) i; ANALYZE candidates;
EXPLAIN (ANALYZE,BUFFERS) SELECT p.pid, EXISTS(SELECT 1 FROM appointments h JOIN slots hs ON hs.id=h."slotId" WHERE h."hospitalId"='H1' AND h."patientId"=p.pid AND h.status='COMPLETED' AND hs."startTime"<timestamp '2026-02-01') FROM candidates p;
EXPLAIN (ANALYZE,BUFFERS) SELECT p.pid,h.first FROM candidates p JOIN (SELECT a."patientId",MIN(s."startTime") first FROM appointments a JOIN slots s ON s.id=a."slotId" WHERE a."hospitalId"='H1' AND a.status='COMPLETED' GROUP BY a."patientId") h ON h."patientId"=p.pid;
