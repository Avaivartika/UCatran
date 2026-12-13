"""Read-only evidence for file guides. Never accepts a URL from the renderer."""
import base64
import hashlib
import io
import json
import re
import tempfile
import zipfile
import zlib
from collections import Counter, OrderedDict
from pathlib import Path

from course_catalog import read_records, resource_url, validate_download
from library_index import file_signature
from moodle_mcp.moodle import Moodle, LoginRequired, MoodleError, MoodleTransportError
from task_board import extract_task_file

MAX_FILE = 40 * 1024 * 1024
PICTURES = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.tiff', '.bmp', '.avif'}
DOCUMENTS = {'.txt', '.md', '.csv', '.html', '.htm', '.docx', '.pptx', '.xlsx', '.pdf', '.3dm', '.gh'}
BRIEF = re.compile(r'(?:coursework|assessment|assignment|project|task)[\s_-]*(?:brief|instructions?|requirements?)|rubric|marking criteria|评分标准|作业要求', re.I)
MEMO = OrderedDict()


def clean(value, length=2000):
    text = re.sub(r'https?://\S+|(?:w?stoken|token|sesskey|api_key)=\S+|[\w.+-]+@[\w.-]+\.\w+|[A-Za-z]:\\[^\r\n]+', ' ', str(value or ''), flags=re.I)
    return ' '.join(text.replace('\x00', ' ').split())[:length]


def sample(values, count):
    if len(values) <= count:
        return values
    if count <= 1:
        return values[:count]
    return [values[round(i * (len(values)-1)/(count-1))] for i in range(count)]


def preview(image):
    from PIL import ImageOps
    if image.width * image.height > 40000000:
        raise ValueError('图片像素过多')
    image.thumbnail((1050, 1050))
    buffer = io.BytesIO()
    ImageOps.exif_transpose(image).convert('RGB').save(buffer, format='JPEG', quality=77)
    return base64.b64encode(buffer.getvalue()).decode('ascii')


def pdf_pages(path, pictures):
    import pypdfium2 as pdfium
    with pdfium.PdfDocument(path) as doc:
        numbers = sample(list(range(len(doc))), 5)
        if len(doc)>5:
            numbers = sorted({0, 1, *sample(list(range(2,len(doc))), 3)})
            try:
                important = [entry.page_index for entry in doc.get_toc() if entry.page_index is not None
                             and re.search(r'criteria|requirements?|deliverables?|conclusions?|summary|submission',entry.title,re.I)]
                numbers = sorted(set(numbers + important[:2]))
            except Exception:
                pass
        scan = []
        for i in numbers:
            page = doc[i]
            try:
                text = page.get_textpage()
                try:
                    content = clean(text.get_text_bounded(), 16000)
                finally:
                    text.close()
                if len(content) < 130:
                    scan.append(i)
                if content:
                    yield {'at':f'第 {i+1} 页', 'text':content, 'pages':len(doc)}
            finally:
                page.close()
        for i in sample(scan, pictures):
            page = doc[i]
            try:
                width, height = page.get_size()
                bitmap = page.render(scale=min(2.0, 1050/max(width, height)))
                try:
                    yield {'at':f'第 {i+1} 页图像', 'image':preview(bitmap.to_pil()), 'pages':len(doc)}
                finally:
                    bitmap.close()
            finally:
                page.close()


def extract(path, pictures=3, nested=False):
    ext = path.suffix.lower()
    if ext == '.pdf':
        yield from pdf_pages(path, pictures)
    elif ext in PICTURES:
        if not pictures:
            return
        from PIL import Image
        if ext in ('.heic', '.heif'):
            import pillow_heif
            pillow_heif.register_heif_opener()
        with Image.open(path) as im:
            yield {'at':'图片', 'image':preview(im)}
    elif ext == '.3dm':
        import rhino3dm
        model = rhino3dm.File3dm.Read(str(path))
        if model is None:
            return
        layers = {layer.Index:layer.Name for layer in model.Layers}
        objects = Counter()
        for i, obj in enumerate(model.Objects):
            if i >= 25000:
                break
            objects[(layers.get(obj.Attributes.LayerIndex, ''), type(obj.Geometry).__name__)] += 1
        if objects:
            summary = [f'{name} / {kind} × {n}' for (name,kind),n in objects.most_common(80)]
            yield {'at':'Rhino 图层与几何对象', 'text':clean('；'.join(summary), 4000)}
    elif ext == '.gh':
        data = zlib.decompressobj(-15).decompress(path.read_bytes(), 16*1024*1024)
        names = re.findall(rb'(?:Name|NickName)\xff\xff\xff\xff\x0a\x00\x00\x00[\x03-\x7f]([ -~]{3,100})', data)
        if names:
            yield {'at':'Grasshopper 组件名称', 'text':clean(' / '.join(dict.fromkeys(n.decode('ascii') for n in names)), 5000)}
    elif ext == '.zip' and not nested:
        # No extractall, no executable content, no use of member paths on disk.
        with zipfile.ZipFile(path) as archive, tempfile.TemporaryDirectory() as tmp:
            members = [item for item in archive.infolist() if not item.is_dir() and not item.filename.startswith('__MACOSX/')]
            readable = [m for m in members if Path(m.filename).suffix.lower() in DOCUMENTS | PICTURES]
            readable.sort(key=lambda m:(not bool(re.search('readme|brief|guide|instructions',m.filename,re.I)), m.file_size))
            used = 0
            for idx, item in enumerate(readable[:2]):
                suffix = Path(item.filename).suffix.lower()
                if suffix not in DOCUMENTS | PICTURES or item.file_size > 25*1024*1024 or item.flag_bits & 1:
                    continue
                used += item.file_size
                if used > 48*1024*1024:
                    break
                target = Path(tmp) / (str(idx)+suffix)
                target.write_bytes(archive.read(item))
                for part in extract(target, min(pictures, 1), True):
                    part['at'] = clean(Path(item.filename).name, 90)+' · '+part['at']
                    part['archive'] = len(members)
                    if part.get('image'):
                        pictures -= 1
                    yield part
    elif ext in DOCUMENTS:
        if ext in ('.docx', '.pptx', '.xlsx'):
            with zipfile.ZipFile(path) as archive:
                if sum(e.file_size for e in archive.infolist() if e.filename.endswith('.xml')) > 80*1024*1024:
                    raise ValueError('文档内部 XML 过大')
        for page, text in extract_task_file(path, sample_limit=5):
            label = ('幻灯片 ' if ext == '.pptx' else '工作表 ')+str(page) if page else '正文'
            for offset in sample(list(range(0, len(text), 4000)), 4):
                value = clean(text[offset:offset+4000], 4000)
                if value:
                    yield {'at':label+(f' · 第 {offset//4000+1} 段' if len(text)>4000 else ''), 'text':value}


def excerpts(path, budget, pictures):
    chunks = []
    for part in extract(path, pictures):
        chunks.append(part)
        if len(chunks) >= 700:
            break
    texts = [p for p in chunks if 'text' in p]
    visuals = [p for p in chunks if 'image' in p]
    selected = sample(texts, max(1, budget//480))
    # Retain instruction and marking pages even when sampling a long handout.
    if len(selected) < len(texts) and len(selected) >= 5:
        key = [p for p in texts if re.search(r'\b(?:must|submit|deliverable|criteria|weighting|rubric)\b', p['text'], re.I)]
        for i, part in enumerate([p for p in key if p not in selected][:len(selected)//4]):
            selected[2*i+1] = part
    short = len(selected)<len(texts) or path.suffix.lower() in ('.zip','.3dm','.gh','.pptx','.xlsx') or any('段' in p['at'] for p in texts)
    if any(p.get('pages',0)>len(texts) or 'archive' in p for p in chunks):
        short = True
    left = budget
    for i, part in enumerate(sorted(selected, key=lambda p:len(p['text']))):
        limit = left//(len(selected)-i)
        short |= len(part['text'])>limit
        part['text'] = part['text'][:limit]
        left -= len(part['text'])
    return [p for p in chunks if p in selected] + visuals[:pictures], short


def load(path, fallback):
    try:
        return json.loads(path.read_text(encoding='utf8'))
    except (OSError, ValueError):
        return fallback


def safe_local(root, relative):
    if not relative or Path(relative).is_absolute() or '..' in Path(relative).parts:
        raise ValueError('资料不在本地资料库内')
    path = (root/relative).resolve()
    if not path.is_relative_to(root) or not path.is_file() or path.name.endswith('.partial'):
        raise ValueError('本地文件已移动，请刷新资料库')
    return path


def plan(s, group):
    """Only resolve resources from the current account's trusted snapshot or library."""
    cid = str(group.get('courseId') or '')
    if cid and not re.fullmatch(r'[0-9]{1,12}', cid):
        raise ValueError('无效课程编号')
    page = load(s.home/'course-pages'/(cid+'-rich.json'), {}) if cid else {}
    if str(page.get('id', '')) != cid:
        page = {}
    root = s.download_dir.resolve()
    local = {}
    for rel, record in read_records(s.home).items():
        if str(record.get('courseId')) != cid:
            continue
        try:
            path = safe_local(root, rel)
            if path.stat().st_size == record.get('size'):
                local[(record.get('resourceId'),record.get('version'))] = path
        except (OSError, ValueError):
            pass
    resources, briefs, instructions = {}, [], []
    for section in page.get('sections', []):
        for item in [None, *section.get('items', [])]:
            title = (item or {}).get('name','')
            description = (item or {}).get('description') or ''
            if description and ((item or {}).get('type') == 'assign' or BRIEF.search(title)):
                instructions.append({'name':clean(title,160),'text':clean(description)})
            for f in (item or section).get('files', []):
                if not resource_url(f.get('url'), s.base_url):
                    continue
                info = {**f, 'local':local.get((f['id'],f['version'])), 'section':section.get('name'),
                        'activity':title, 'description':description, 'summary':section.get('summary')}
                resources[f['id']] = info
                if BRIEF.search(title+' '+f['name']) and Path(f['name']).suffix.lower() in DOCUMENTS:
                    briefs.append(info)
    tasks = load(s.home/'task-inventory.json', {}).get('tasks',[]) if cid else []
    requirements = []
    for task in tasks:
        if str(task.get('courseId')) != cid or task.get('stale') or not task.get('description'):
            continue
        if task.get('type') not in ('assign','coursework','workshop','quiz') and task.get('category')!='deadline':
            continue
        requirements.append({'name':clean(task.get('name'),160), 'text':clean(task['description'],2800)})
    refs = group.get('files')
    if not isinstance(refs,list) or not 1 <= len(refs) <= 1000:
        raise ValueError('没有可读取的资料')
    files = []
    for ref in refs:
        info = resources.get(ref.get('id'))
        if ref.get('relativePath'):
            path = safe_local(root, ref['relativePath'])
            if not info or info.get('version')!=ref.get('version') or info.get('local')!=path:
                info = {'local':path, 'name':path.name, 'size':path.stat().st_size}
        elif not info or info.get('version') != ref.get('version'):
            raise ValueError('课程文件已变化，请刷新课程清单')
        files.append(info)
    if not page:
        briefs = []
    briefs.sort(key=lambda f:(f.get('section')!=files[0].get('section'), 'coursework' not in f['activity'].lower()))
    briefs = [f for f in briefs if (f.get('size') or 0)<8*1024*1024][:1]
    facts = {key:clean(files[0].get(key) or group.get(key), 1200) for key in ('activity','section','summary','description')}
    facts['course'] = clean(page.get('course') or group.get('course'), 200)
    facts['requirements'] = (requirements+instructions)[:6]
    def stamp(f):
        path = f.get('local')
        return [f.get('id'),f.get('version'),f['name'],file_signature(path.stat()) if path else None]
    revision = hashlib.sha256(json.dumps([cid, facts, [stamp(f) for f in files], [stamp(f) for f in briefs]], sort_keys=True).encode()).hexdigest()
    return revision, facts, files, briefs


def read_group(s, group, inspect=False):
    revision, context, files, briefs = plan(s,group)
    if inspect:
        return {'revision':revision}
    client = None
    fragments, notes, course_sources = [], [], []
    def read(f, budget, pictures):
        nonlocal client
        suffix = Path(f['name']).suffix.lower()
        if suffix not in DOCUMENTS | PICTURES | {'.zip'}:
            raise ValueError('暂不支持这种格式')
        if not f.get('local') and (f.get('size') or 0)>MAX_FILE:
            raise ValueError('超过 40 MB 自动取样上限，可先下载到资料库')
        path = f.get('local')
        key = (str(s.home), f.get('id'), f.get('version'), str(path), file_signature(path.stat()) if path else None, budget, pictures)
        if key in MEMO:
            MEMO.move_to_end(key)
            return MEMO[key]
        if path:
            if path.stat().st_size>MAX_FILE and (suffix!='.pdf' or path.stat().st_size>250*1024*1024):
                raise ValueError('超过文件解析上限')
            result = excerpts(path, budget, pictures)
        else:
            if not client:
                client = Moodle(s)
            with tempfile.TemporaryDirectory(prefix='ucatran-read-') as tmp:
                path = Path(tmp)/('material'+suffix)
                client.download(f['url'],path,max_bytes=MAX_FILE)
                validate_download(path, f['name'], f.get('size'))
                result = excerpts(path,budget,pictures)
        if not result[0]:
            raise ValueError('未提取到可用正文或图像')
        if len(MEMO)>=36:
            MEMO.popitem(last=False)
        MEMO[key]=result
        return result

    def collect(f, budget, pictures, dest):
        name = clean(f['name'],180)
        try:
            parts, short = read(f, budget, pictures)
            for part in parts:
                dest.append({'name':name,**part})
            return short
        except LoginRequired:
            reason = 'Moodle 登录已失效'
        except MoodleTransportError:
            reason = '网络连接中断'
        except MoodleError as e:
            reason = 'Moodle 要求浏览器验证或未授权' if '拒绝' in str(e) else 'Moodle 未提供有效文件'
        except ValueError as e:
            reason = str(e) if str(e).startswith(('超过 ', '超过文件解析上限','暂不支持这种格式','未提取到可用正文或图像')) else '文件格式不支持或内容损坏'
        except Exception:
            reason = '无法解析文件'
        notes.append(('作业依据 · ' if dest is course_sources else '')+name+' · '+reason)
        return False

    try:
        usable = [f for f in files if Path(f['name']).suffix.lower() in DOCUMENTS | PICTURES | {'.zip'}]
        for f in files:
            if f not in usable:
                notes.append(clean(f['name'],150)+' · 暂不支持这种格式')
        # Pick a short introductory document and a complementary format when possible.
        def rank(f):
            ext = Path(f['name']).suffix.lower()
            return (not f.get('local') and (f.get('size') or 0)>MAX_FILE,
                    not bool(re.search(r'brief|readme|instructions|introduct|overview|rubric|summary|guide',f['name'],re.I)),
                    ext not in ('.pdf','.docx','.txt','.pptx','.md','.html'), not bool(f.get('local')), f.get('size') or 0)
        usable.sort(key=rank)
        chosen = usable[:1]
        if len(usable)>1:
            first = Path(usable[0]['name']).suffix.lower()
            chosen.append(next((f for f in usable[1:] if Path(f['name']).suffix.lower()!=first and not rank(f)[0]),usable[1]))
        if len(chosen)<len(usable):
            notes.append(f'选取 {len(chosen)} 份代表资料，另有 {len(usable)-len(chosen)} 份未抽取')
        remaining = 48 * 1024 * 1024
        read_count, short = 0, False
        for f in chosen:
            if not f.get('local'):
                size = f.get('size') or 0
                if size > remaining:
                    notes.append(clean(f['name'],150)+' · 本组临时下载达到上限')
                    continue
                remaining -= size
            before = len(fragments)
            short |= collect(f, 9000, 2, fragments)
            if len(fragments)>before:
                read_count += 1
        if fragments:
            for f in briefs:
                if any(f.get('id') == original.get('id') for original in chosen):
                    continue
                collect(f, 9000, 2, course_sources)
        return {'revision':revision,'context':context,'briefs':course_sources,'parts':fragments,'notes':notes[:18],
                'read':read_count,'total':len(files),'partial':short or read_count<len(files)}
    finally:
        if client:
            client._client.close()
