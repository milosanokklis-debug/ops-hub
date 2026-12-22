-- The stored settings row wins over the default, and any settings save wrote the old 5,000,000 into it.
UPDATE kv SET value = json_set(value, '$.d1_daily_read_limit', 500000000)
WHERE key = 'settings' AND json_extract(value, '$.d1_daily_read_limit') = 5000000;
