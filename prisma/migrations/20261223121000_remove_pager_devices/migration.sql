-- The pagers are gone: the app works only on phones. Their table held only pager names and token hashes,
-- which nothing reads any more. This removes it (and its foreign keys and indexes with it).
DROP TABLE IF EXISTS "pager_devices";
