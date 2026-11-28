"""Incremental local SQLite FTS5 index. No network or arbitrary file access."""
import sqlite3, re, time
from pathlib import Path

def extract(path):
    if path.stat().st_size > 30*1024*1024:
        raise ValueError('超过 30 MB，未建立索引')
    if path.suffix.lower() == '.pdf':
        from pypdf import PdfReader
        reader = PdfReader(path)
        for number, page in enumerate(reader.pages, 1):
            yield number, page.extract_text() or ''
    else:
        yield 0, path.read_text(encoding='utf-8-sig', errors='replace')

def file_signature(stat):
    return ':'.join(map(str, (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino)))

def search_library(root, home, query='', rebuild=False, scope=''):
    root, home = Path(root).resolve(), Path(home)
    query = str(query).strip()
    unfiled = scope == '@unfiled'
    scoped = (root / str(scope)).resolve() if scope and not unfiled else root
    if not scoped.is_relative_to(root): raise ValueError('检索范围超出资料库')
    if len(query) > 200: raise ValueError('检索词最多 200 字')
    db = sqlite3.connect(home/'library-index.sqlite')
    db.create_function('filename', 1, lambda value: Path(value).name, deterministic=True)
    db.create_function('parentdir', 1, lambda value: str(Path(value).parent), deterministic=True)
    warnings=[]; seen=set()
    try:
        db.execute('CREATE TABLE IF NOT EXISTS documents(path TEXT PRIMARY KEY, signature TEXT, indexed REAL, warning TEXT)')
        columns={column[1] for column in db.execute('PRAGMA table_info(documents)')}
        for name,kind in [('signature','TEXT'),('indexed','REAL'),('warning','TEXT')]:
            if name not in columns: db.execute(f'ALTER TABLE documents ADD COLUMN {name} {kind}')
        db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(path UNINDEXED, page UNINDEXED, part UNINDEXED, body, tokenize='trigram')")
        if rebuild:
            db.execute('DELETE FROM documents'); db.execute('DELETE FROM passages')
        now=time.time()
        previous={key:(signature,indexed,warning) for key,signature,indexed,warning in db.execute('SELECT path,signature,indexed,warning FROM documents')}
        for path in root.rglob('*'):
            if not path.is_file() or path.suffix.lower() not in ('.pdf','.txt','.md','.csv'): continue
            resolved=path.resolve()
            if path.is_symlink() or not resolved.is_relative_to(root): continue
            key=str(resolved); seen.add(key)
            try:
                stat=path.stat()
                if stat.st_size > 30*1024*1024: raise ValueError('超过 30 MB')
                signature=file_signature(stat)
                old=previous.get(key)
                if old and old[0]==signature and old[1] and now-old[1]<86400:
                    if old[2]: warnings.append({'file':path.name,'error':old[2]})
                    continue
                # Extract before replacing the old index; failure removes stale results.
                chunks=[]
                for page,text in extract(path):
                    for part,offset in enumerate(range(0,len(text),1600)):
                        chunks.append((key,page,part+1,text[offset:offset+1800]))
                if file_signature(path.stat())!=signature:
                    raise ValueError('文件正在更新')
                db.execute('DELETE FROM passages WHERE path=?',(key,))
                db.executemany('INSERT INTO passages(path,page,part,body) VALUES(?,?,?,?)',chunks)
                warning='' if chunks else '未提取到文本，扫描 PDF 需要 OCR'
                db.execute('INSERT OR REPLACE INTO documents(path,signature,indexed,warning) VALUES(?,?,?,?)',(key,signature,now,warning))
                if warning: warnings.append({'file':path.name,'error':warning})
            except Exception:
                db.execute('DELETE FROM passages WHERE path=?',(key,));db.execute('DELETE FROM documents WHERE path=?',(key,))
                warnings.append({'file':path.name,'error':'无法索引：损坏、加密、不支持的内容或超过 30 MB'})
        for (key,) in db.execute('SELECT path FROM documents').fetchall():
            if key not in seen:
                db.execute('DELETE FROM documents WHERE path=?',(key,));db.execute('DELETE FROM passages WHERE path=?',(key,))
        db.commit()
        count=db.execute('SELECT count(*) FROM documents').fetchone()[0]
        terms=re.findall(r'[^\s]+',query.casefold())[:12]
        results=[]
        if terms:
            # LIKE is accelerated by the trigram index for >=3 characters and
            # still supports one/two-character Chinese terms without tokenizer loss.
            escaped=[t.replace('\\','\\\\').replace('%','\\%').replace('_','\\_') for t in terms]
            # Keep the body trigram lookup indexable, and union filename matches
            # so an agent can locate a document by the user's supplied name.
            where=' AND '.join("rowid IN (SELECT rowid FROM passages WHERE body LIKE ? ESCAPE '\\' UNION SELECT rowid FROM passages WHERE filename(path) LIKE ? ESCAPE '\\')" for _ in escaped)
            params=tuple('%'+term+'%' for term in escaped for _ in range(2))
            if unfiled:
                where += ' AND parentdir(path) IN (?, ?)'
                params += (str(root), str(root / 'Moodle'))
            if scoped != root:
                prefix = str(scoped) + __import__('os').sep
                where += " AND path LIKE ? ESCAPE '\\'"
                params += (prefix.replace('\\','\\\\').replace('%','\\%').replace('_','\\_')+'%',)
            rows=db.execute('SELECT path,page,part,body FROM passages WHERE '+where+' LIMIT 100',params).fetchall()
            for key,page,part,body in rows:
                pos=min((body.casefold().find(t) for t in terms if t in body.casefold()),default=0)
                results.append({'path':key,'file':Path(key).name,'relativePath':str(Path(key).relative_to(root)),'page':page,'part':part,'excerpt':body[max(0,pos-100):pos+500],'score':sum(body.casefold().count(t) for t in terms)})
            results.sort(key=lambda x:(-x['score'],x['file'],x['page'],x['part']))
        return {'results':results[:20],'documents':count,'warnings':warnings,'note':'本地全文检索；PDF 按页定位，无 OCR；每个文件最大 30 MB。多词以空格分隔，返回同时包含各词的片段。'}
    finally: db.close()
