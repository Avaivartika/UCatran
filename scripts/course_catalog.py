"""Safe Moodle presentation data and course/section library organization."""
import base64
import hashlib
import re
import time
import json
import os
import uuid
from pathlib import Path
from urllib.parse import urljoin, urlparse, urlunparse, parse_qsl, urlencode, unquote
from bs4 import BeautifulSoup, NavigableString, Comment
from moodle_mcp.moodle import LoginRequired, MoodleError, MoodleTransportError


def public_url(value, base):
    url = urlparse(urljoin(base + '/', str(value or '')))
    if url.scheme not in ('https', 'http') or url.username or url.password:
        return ''
    return urlunparse(url._replace(query=urlencode([(k, v) for k, v in parse_qsl(url.query) if k.lower() not in ('token', 'wstoken')])) )


def resource_url(value, base):
    """Normalize Moodle file URLs and reject foreign origins before using credentials."""
    if not value:
        return ''
    try:
        url = urlparse(public_url(value, base))
    except ValueError:
        return ''
    origin = urlparse(base)
    if url.scheme != 'https' or url.netloc != origin.netloc:
        return ''
    path = url.path.removeprefix('/webservice')
    if not path.startswith('/pluginfile.php/'):
        return ''
    query = urlencode(sorted((k, v) for k, v in parse_qsl(url.query) if k.lower() not in ('forcedownload', 'sesskey')))
    return urlunparse(url._replace(path=path, query=query, fragment=''))


def catalog_resources(moodle, course_id, sections):
    """Index files by visible section and activity, with the Moodle source kept intact."""
    base = moodle.settings.base_url
    resources, warnings = {}, []
    assignments = {}
    if any(m.get('modname') == 'assign' and m.get('uservisible') is not False
           for s in sections for m in s.get('modules', []) if s.get('uservisible') is not False):
        try:
            payload = moodle.call('mod_assign_get_assignments', courseids=[course_id])
            for course in payload.get('courses', []):
                if str(course.get('id')) == str(course_id):
                    assignments.update((str(a['id']), a) for a in course.get('assignments', []))
            if payload.get('warnings'):
                warnings.append('Moodle 返回了部分作业附件，请在原作业页核对。')
        except MoodleError:
            warnings.append('暂时无法读取作业附件，可在 Moodle 作业页核对。')

    def collect(section, module, files, html_sources):
        group = {}
        def add(file, source):
            url = resource_url(file.get('fileurl'), base)
            if not url or url in group:
                return
            name = file.get('filename') or unquote(urlparse(url).path.rsplit('/', 1)[-1])
            if not name or name in ('.', '..'):
                return
            file_id = hashlib.sha256(json.dumps([course_id, section['id'], (module or {}).get('id'), url]).encode()).hexdigest()
            modified = file.get('timemodified') or None
            size = file.get('filesize')
            version = hashlib.sha256(json.dumps([file_id, modified, size]).encode()).hexdigest()
            item = {'id':file_id, 'version':version, 'name':name, 'url':url,
                    'size':size, 'modified':modified, 'filepath':file.get('filepath') or '/',
                    'mimetype':file.get('mimetype'), 'source':source}
            group[url] = item
            resources[file_id] = (section, module, item)
        for file, source in files:
            add(file, source)
        for html, source in html_sources:
            for link in BeautifulSoup(html or '', 'html.parser').find_all('a', href=True):
                add({'fileurl':link['href']}, source)
        return list(group.values())

    by_section, by_module = {}, {}
    for section in sections:
        if section.get('uservisible') is False:
            continue
        by_section[section['id']] = collect(section, None, [], [(section.get('summary'), '章节正文链接')])
        for module in section.get('modules', []):
            if module.get('uservisible') is False:
                continue
            assignment = assignments.get(str(module.get('instance')), {}) if module.get('modname') == 'assign' else {}
            attachments = [(f, '作业附件') for f in assignment.get('introattachments', [])]
            attachments += [(f, '作业正文链接') for f in assignment.get('introfiles', [])]
            files = [(f, '资料文件夹' if module.get('modname') == 'folder' else '活动文件')
                     for f in module.get('contents', []) if f.get('type') == 'file'
                     and not (module.get('modname') == 'page' and f.get('filename') == 'index.html'
                              and not f.get('filesize'))]
            by_module[module['id']] = collect(section, module, attachments + files,
                                             [(module.get('description'), '活动正文链接'), (assignment.get('intro'), '作业正文链接')])
    return resources, by_section, by_module, warnings


def rich_content(html, base):
    """Return a small DOM description. Never pass scripts, styles or HTML to the UI."""
    soup = BeautifulSoup(str(html or '')[:150000], 'html.parser')
    for bad in soup(['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'svg']):
        bad.decompose()
    allowed = {'p', 'div', 'span', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'u', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'br', 'hr', 'a', 'img'}
    budget = [1500]
    def visit(node, depth=0):
        if budget[0] <= 0 or depth > 24 or isinstance(node, Comment): return []
        budget[0] -= 1
        if isinstance(node, NavigableString): return [{'text': str(node)}]
        children = [item for child in node.children for item in visit(child, depth + 1)]
        tag = node.name
        if tag not in allowed: return children
        result = {'tag': tag, 'children': children}
        if tag == 'a': result['url'] = public_url(node.get('href', ''), base) if node.get('href') else ''
        if tag == 'img':
            result['url'] = public_url(node.get('src', ''), base) if node.get('src') and '@@PLUGINFILE@@' not in node.get('src', '') else ''
            result['alt'] = str(node.get('alt') or '课程图片')[:200]
        if tag in ('th', 'td'):
            for attr in ('colspan', 'rowspan'):
                if str(node.get(attr, '')).isdigit(): result[attr] = min(20, int(node[attr]))
        return [result]
    return [item for child in soup.children for item in visit(child)]


def course_image_url(course, base):
    for file in course.get('overviewfiles', []):
        if file.get('isimage') or str(file.get('mimetype', '')).startswith('image/'):
            return public_url(file.get('fileurl'), base)
    return public_url(course.get('courseimage'), base) if course.get('courseimage') else ''


def image_bytes(path):
    raw = path.read_bytes()
    mime = 'image/png' if raw.startswith(b'\x89PNG\r\n\x1a\n') else 'image/jpeg' if raw.startswith(b'\xff\xd8\xff') else 'image/gif' if raw.startswith((b'GIF87a', b'GIF89a')) else 'image/webp' if raw.startswith(b'RIFF') and raw[8:12] == b'WEBP' else ''
    if not mime:
        raise ValueError('课程图片格式不受支持')
    return mime, raw


def image_data(moodle, url):
    """Cache authenticated raster images outside the document library."""
    url = public_url(url, moodle.settings.base_url)
    parsed, origin = urlparse(url), urlparse(moodle.settings.base_url)
    if parsed.scheme != 'https' or parsed.netloc != origin.netloc or not parsed.path.startswith(('/pluginfile.php/', '/webservice/pluginfile.php/')):
        raise ValueError('课程图片必须来自当前 Moodle 站点')
    folder = moodle.settings.home / 'course-images'
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / (hashlib.sha256(url.encode()).hexdigest() + '.image')
    cached = None
    age = 86400
    try:
        cached = image_bytes(target)
        age = max(0, time.time() - target.stat().st_mtime)
    except (OSError, ValueError):
        pass
    if cached is None or age >= 86400:
        temp = folder / (uuid.uuid4().hex + '.partial')
        try:
            moodle.download(url, temp, max_bytes=5 * 1024 * 1024)
            updated = image_bytes(temp)
            temp.replace(target)
            cached, age = updated, 0
        except Exception:
            if cached is None:
                raise
        finally:
            temp.unlink(missing_ok=True)
    mime, raw = cached
    return {'data': 'data:' + mime + ';base64,' + base64.b64encode(raw).decode(), 'ttl': max(60, 86400 - age)}


def safe_component(value, maximum=64):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', str(value)).strip(' .')[:maximum].rstrip(' .')
    if not name or name in ('.', '..'): name = '未命名'
    if name.split('.')[0].upper() in {'CON', 'PRN', 'AUX', 'NUL', *('COM'+str(i) for i in range(1,10)), *('LPT'+str(i) for i in range(1,10))}: name = '_' + name
    return name


def course_folder(root, course):
    return Path(root) / 'Moodle' / safe_component(str(course['id']) + ' · ' + course['fullname'])


def destination(root, course, section, filename, module=None, source_folder='/'):
    root = Path(root).resolve()
    folder = course_folder(root, course) / safe_component(str(section.get('section', section.get('id', 0))).zfill(2) + ' · ' + str(section.get('name') or '课程资料'), 40)
    if module: folder /= safe_component(str(module['id']) + ' · ' + str(module.get('name') or '资料'), 32)
    parts = [part for part in str(source_folder).replace('\\', '/').split('/') if part and part not in ('.', '..')]
    if parts:
        nested = folder.joinpath(*(safe_component(part, 36) for part in parts))
        if len(str(nested)) <= 194:
            folder = nested
        else:
            digest = hashlib.sha256(str(source_folder).encode()).hexdigest()[:8]
            folder /= safe_component(parts[-1], 16) + '-' + digest
    folder = folder.resolve()
    if not folder.is_relative_to(root): raise ValueError('资料目录超出资料库')
    name = safe_component(filename, 1024)
    # Leave headroom for Windows' legacy MAX_PATH and the atomic .partial suffix.
    available = min(140, max(24, 235 - len(str(folder))))
    if len(name) > available:
        suffix = Path(name).suffix[:15]
        digest = hashlib.sha256(str(filename).encode()).hexdigest()[:8]
        name = name[:max(1, available-len(suffix)-9)].rstrip(' .') + '-' + digest + suffix
    return folder / name


def locate_resource(moodle, course_id, module_id, url):
    course = moodle.find_course(str(course_id))
    for section in moodle.course_contents(course['id']):
        for module in section.get('modules', []):
            if str(module.get('id')) != str(module_id): continue
            for file in module.get('contents', []):
                if file.get('type') == 'file' and public_url(file.get('fileurl'), moodle.settings.base_url) == public_url(url, moodle.settings.base_url):
                    return course, section, module, file
    raise ValueError('该资料不属于所选课程活动，请刷新课程后重试')


def validate_download(path, filename, size):
    if size is not None and size != path.stat().st_size:
        raise ValueError('文件大小与 Moodle 清单不符，请刷新清单后重试。')
    suffix = Path(filename).suffix.lower()
    with path.open('rb') as stream:
        header = stream.read(1024)
    if suffix == '.pdf' and b'%PDF-' not in header:
        raise ValueError('Moodle 未返回有效 PDF，请到原页面核对。')
    if suffix in ('.docx', '.xlsx', '.pptx', '.zip') and not header.startswith((b'PK\x03\x04', b'PK\x05\x06', b'PK\x07\x08')):
        raise ValueError('Moodle 未返回有效的压缩文档，请到原页面核对。')
    if header.lstrip().startswith(b'{') and path.stat().st_size < 65536:
        try:
            payload = json.loads(path.read_text(encoding='utf8'))
        except (ValueError, UnicodeError):
            payload = None
        if isinstance(payload, dict) and payload.get('exception') and payload.get('errorcode'):
            if payload['errorcode'] in ('invalidtoken', 'invalidlogin'):
                raise LoginRequired()
            raise MoodleError('Moodle 返回文件访问错误，请在原页面核对权限。')


def read_records(home):
    try:
        records = json.loads((home / 'download-records.json').read_text(encoding='utf8'))
        return {key: value for key, value in records.items() if isinstance(value, dict)} if isinstance(records, dict) else {}
    except (OSError, ValueError):
        return {}


def write_records(home, records):
    manifest = home / 'download-records.json'
    temp = manifest.with_name(uuid.uuid4().hex + '.tmp')
    try:
        temp.write_text(json.dumps(records, ensure_ascii=False), encoding='utf8')
        temp.replace(manifest)
    finally:
        temp.unlink(missing_ok=True)


def store_resource(moodle, course, section, module, file, records):
    root = moodle.settings.download_dir.resolve()
    dest = destination(root, course, section, file['name'], module, file['filepath'])
    url, version = file['url'], file['version']
    details = {'resourceId':file['id'], 'version':version, 'name':file['name'],
               'course':course['fullname'], 'courseId':course['id'],
               'section':section.get('name') or '课程概览', 'sectionId':section['id'],
               'sectionNumber':section.get('section', 0), 'activity':(module or {}).get('name', ''),
               'moduleId':(module or {}).get('id'), 'sourceFolder':file['filepath'],
               'sourceModified':file['modified'], 'source':file['source']}
    result = {'id':file['id'], 'course':details['course'], 'section':details['section'],
              'metadata':{key:file[key] for key in ('version', 'size', 'modified')}}
    old_versions = {hashlib.sha256((old_url + ':' + str(file['modified'] or file['size'] or '')).encode()).hexdigest()
                    for old_url in (url, url.replace('/pluginfile.php/', '/webservice/pluginfile.php/', 1))}
    for key, record in records.items():
        current = record.get('resourceId') == file['id'] and record.get('version') == version
        legacy = not record.get('resourceId') and record.get('course') == details['course'] and record.get('version') in old_versions
        if not (current or legacy):
            continue
        cached = (root / key).resolve()
        if not cached.is_relative_to(root):
            continue
        try:
            validate_download(cached, file['name'], file['size'] if file['size'] is not None else record.get('size'))
        except (OSError, ValueError, MoodleError, LoginRequired):
            continue
        if legacy:
            records[key] = {**record, **details, 'size':cached.stat().st_size}
            write_records(moodle.settings.home, records)
        return {**result, 'path':str(cached), 'exists':True, 'status':'existing'}
    if dest.exists() or str(dest.relative_to(root)) in records:
        tag = version[:10]
        dest = dest.with_name(dest.stem[:max(1, len(dest.stem)-11)] + '-' + tag + dest.suffix)
        if dest.exists() or str(dest.relative_to(root)) in records:
            dest = dest.with_name(dest.stem[:max(1, len(dest.stem)-11)] + '-' + uuid.uuid4().hex[:10] + dest.suffix)
    dest.parent.mkdir(parents=True, exist_ok=True)
    staged = dest.with_name(uuid.uuid4().hex[:12] + '.partial')
    try:
        if file['size'] is not None and file['size'] > 250 * 1024 * 1024:
            raise ValueError('超过应用内单文件 250 MB 上限，请在 Moodle 下载。')
        size = moodle.download(url, staged)
        validate_download(staged, file['name'], file['size'])
        if os.name == 'nt':
            staged.rename(dest)
        else:
            os.link(staged, dest)
        key = str(dest.relative_to(root))
        records[key] = {**details, 'size':size, 'downloadedAt':time.time()}
        try:
            write_records(moodle.settings.home, records)
        except OSError:
            records.pop(key)
            dest.unlink()
            raise
    finally:
        staged.unlink(missing_ok=True)
    return {**result, 'path':str(dest), 'bytes':size, 'status':'downloaded'}


def download_resource(moodle, args):
    course = moodle.find_course(str(args['courseId']))
    index, _, _, _ = catalog_resources(moodle, course['id'], moodle.course_contents(course['id']))
    url = resource_url(args['url'], moodle.settings.base_url)
    for section, module, file in index.values():
        if str((module or {}).get('id')) == str(args['moduleId']) and file['url'] == url:
            return store_resource(moodle, course, section, module, file, read_records(moodle.settings.home))
    raise ValueError('该资料不属于所选课程活动，请刷新课程后重试。')


def download_resources(moodle, course_id, ids, progress):
    if not isinstance(ids, list) or not 1 <= len(ids) <= 500 or any(not isinstance(key, str) for key in ids):
        raise ValueError('每批请选择 1 到 500 份课程文件。')
    ids = list(dict.fromkeys(ids))
    course = moodle.find_course(str(course_id))
    index, _, _, _ = catalog_resources(moodle, course['id'], moodle.course_contents(course['id']))
    records = read_records(moodle.settings.home)
    results, paused = [], None
    for key in ids:
        item = index.get(key)
        if paused:
            result = {'id':key, 'status':'pending', 'error':paused}
        elif not item:
            result = {'id':key, 'status':'failed', 'error':'当前课程清单找不到此文件，请刷新。'}
        else:
            try:
                result = store_resource(moodle, course, *item, records)
            except LoginRequired:
                paused = 'Moodle 登录已失效，请重新登录后重试。'
                result = {'id':key, 'status':'failed', 'error':paused}
            except MoodleTransportError as error:
                paused = str(error)
                result = {'id':key, 'status':'failed', 'error':paused}
            except (MoodleError, ValueError) as error:
                result = {'id':key, 'status':'failed', 'error':str(error)}
            except OSError:
                result = {'id':key, 'status':'failed', 'error':'无法写入资料库，请检查磁盘空间和目录权限。'}
        results.append(result)
        progress(phase='course-download', courseId=course_id, done=len(results), total=len(ids), file=result)
    return {'results':results}


def organize_downloads(moodle):
    """Move only legacy loose Moodle downloads whose course can be identified uniquely."""
    root = moodle.settings.download_dir.resolve()
    legacy = root / 'Moodle'
    loose = [p for p in legacy.glob('*') if p.is_file() and not p.is_symlink() and not p.name.endswith('.partial')]
    if not loose: return {'moved': 0, 'unmatched': 0, 'ambiguous': 0, 'failed': 0}
    candidates, failed = {}, 0
    for course in moodle.courses():
        try: sections = moodle.course_contents(course['id'])
        except Exception:
            # Unknown courses may contain colliding filenames. Do not guess.
            return {'moved': 0, 'unmatched': len(loose), 'ambiguous': 0, 'failed': 1}
        for section in sections:
            for module in section.get('modules', []):
                for file in module.get('contents', []):
                    if file.get('type') != 'file': continue
                    name = re.sub(r'[^\w.\- ()\u4e00-\u9fff]', '_', str(file.get('filename', 'file')))[:160]
                    url = file.get('fileurl', '')
                    hashed = Path(name).stem + '-' + hashlib.sha256(url.encode()).hexdigest()[:8] + Path(name).suffix
                    for old_name in (name, hashed):
                        candidates.setdefault(old_name, {})[(course['id'], section['id'], url)] = (course, section, file)
    moved = unmatched = ambiguous = 0
    for source in loose:
        matches = list(candidates.get(source.name, {}).values())
        if not matches: unmatched += 1; continue
        if len(matches) != 1: ambiguous += 1; continue
        course, section, file = matches[0]
        dest = destination(root, course, section, file.get('filename') or source.name)
        # Check resolved source and destination immediately before the Windows move.
        if not source.resolve().is_relative_to(root) or not dest.resolve().is_relative_to(root): failed += 1; continue
        if dest.exists():
            dest = dest.with_name(dest.stem + '-已有下载-' + hashlib.sha256(str(source).encode()).hexdigest()[:6] + dest.suffix)
        if dest.exists(): failed += 1; continue
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            source.rename(dest)
            moved += 1
        except OSError: failed += 1
    return {'moved': moved, 'unmatched': unmatched, 'ambiguous': ambiguous, 'failed': failed}
