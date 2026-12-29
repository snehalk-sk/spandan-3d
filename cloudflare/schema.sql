CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY AUTOINCREMENT,doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(slot TEXT PRIMARY KEY,doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS media(key TEXT,part INTEGER,mime TEXT,bytes BLOB,PRIMARY KEY(key,part));
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,doc TEXT NOT NULL, razor TEXT UNIQUE, paid TEXT UNIQUE);
CREATE TRIGGER IF NOT EXISTS deduct_paid_stock AFTER UPDATE OF paid ON orders
WHEN OLD.paid IS NULL AND NEW.paid IS NOT NULL
BEGIN
  UPDATE products SET doc=json_set(doc,'$.stock',max(0,json_extract(doc,'$.stock')-
    (SELECT sum(json_extract(value,'$.quantity')) FROM json_each(NEW.doc,'$.items')
      WHERE json_extract(value,'$.id')=products.id)))
    WHERE id IN (SELECT json_extract(value,'$.id') FROM json_each(NEW.doc,'$.items'));
END;
