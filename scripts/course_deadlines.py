"""Deadlines stated in visible Moodle text, without downloading course files."""
import calendar
import hashlib
import re
from datetime import datetime, timedelta, timezone
from html import escape
from zoneinfo import ZoneInfo

from bs4 import BeautifulSoup

LONDON = ZoneInfo("Europe/London")
MONTHS = {name.lower(): i for i in range(1, 13)
          for name in (calendar.month_name[i], calendar.month_abbr[i])}
MONTHS["sept"] = 9
MONTH = "(?:" + "|".join(MONTHS) + r")\.?"
DAY = r"\d{1,2}(?:st|nd|rd|th)?"
PARTIAL_DATE = re.compile(rf"(?:(?:early|mid|late)[ -]?{MONTH}|{DAY}\s+(?:of\s+)?{MONTH}|{MONTH}\s+{DAY})", re.I)
DATE = re.compile(
    rf"(?<!\d)(?:({DAY})\s+(?:of\s+)?({MONTH})[ ,]+(20\d\d)|"
    rf"({MONTH})\s+({DAY})[ ,]+(20\d\d)|"
    r"(20\d\d)[年/-](\d{1,2})[月/-](\d{1,2})日?|"
    r"(\d{1,2})[/-](\d{1,2})[/-](20\d\d))(?!\d)", re.I)
CLOCK = re.compile(r"(?<![\d./])(?:(\d{1,2})[:.](\d{2})\s*([ap]\.?m\.?)?|"
                   r"(\d{1,2})\s*([ap]\.?m\.?)|(noon|midday))(?![a-z0-9])", re.I)
WEEKDAY = r"(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*"
GAP = re.compile(rf"(?:[\s,.:;：()–—-]|{WEEKDAY}|\b(?:is|by|on|at|of|for|the|to|UK|time|GMT|BST|UTC)\b|为|至)*", re.I)
ACTION = re.compile(
    r"\b(?:submission\s+(?:deadline|date|due(?:\s+date)?)|deadline\s+for\s+submission|"
    r"(?:must\s+)?submit(?:\s+(?:your|the|a))?(?:\s+[\w-]+){0,5}\s+(?:by|before)|"
    r"due(?:\s+date)?|deadline)\b|(?:提交|作业|报告|论文)?截止(?:日期|时间)?", re.I)
WORK = re.compile(r"\b(?:coursework|assessments?|assignment|submission|submit|report|dissertation|project|"
                  r"quiz|essay|presentation|portfolio|homework|deliverable)\b|考核|作业|提交|报告|论文", re.I)
EXCLUDE = re.compile(r"\b(?:hand[\s-]?out|publish(?:ed)?|release[ds]?|opens?|bookings?|sign[ -]?up|"
                     r"registration|tutorial|seminar|office hours|feedback|extensions?|previous|original deadline|"
                     r"cancelled|superseded|not due|no (?:submission )?deadline|example)\b|报名|预约|发放|原截止|取消|延期申请", re.I)
SOURCE = '课程章节说明'
TABLE = '章节日期表'
LABEL = '活动说明'


def clean(value):
    return ' '.join(value.split())


def parse_day(match):
    d, m, y, m2, d2, y2, y3, m3, d3, d4, m4, y4 = match.groups()
    day = int(re.match(r'\d+', d or d2 or d3 or d4).group())
    month = MONTHS[(m or m2).lower().rstrip('.')] if m or m2 else int(m3 or m4)
    return datetime(int(y or y2 or y3 or y4), month, day)


def parse_clock(match):
    h, minutes, suffix, h2, suffix2, noon = match.groups()
    if noon:
        return 12, 0
    hour = int(h or h2)
    if suffix or suffix2:
        if not 1 <= hour <= 12:
            raise ValueError('Invalid clock')
        hour = hour % 12 + (12 if (suffix or suffix2).lower().startswith('p') else 0)
    return hour, int(minutes or 0)


def timing(day, clock, evidence):
    if not clock:
        # Expiry and sorting are UI boundaries, never an invented submission time.
        return dict(timestamp=None, dueDay=day.date().isoformat(),
                    dayStart=int(day.replace(tzinfo=LONDON).timestamp()),
                    dayEnd=int((day+timedelta(days=1)).replace(tzinfo=LONDON).timestamp()))
    hour, minute = parse_clock(clock)
    moment = day.replace(hour=hour, minute=minute)
    if re.search(r'\b(?:[ECMP][DS]T|CET|CEST|IST|HKT|CST|JST)\b|(?:UTC|GMT)\s*[+-]\d|北京时间', evidence, re.I):
        raise ValueError('Unverified time zone')
    zone = re.search(r'\b(UTC|GMT|BST)\b', evidence, re.I)
    if zone:
        offset = 1 if zone[1].upper() == 'BST' else 0
        local = moment.replace(tzinfo=timezone(timedelta(hours=offset)))
    else:
        local = moment.replace(tzinfo=LONDON)
        if local.utcoffset() != local.replace(fold=1).utcoffset():
            raise ValueError('Ambiguous or nonexistent UK time')
    return dict(timestamp=int(local.timestamp()))


def deadline_day(task):
    if task.get('dueDay'):
        return task['dueDay']
    if task.get('timestamp'):
        return datetime.fromtimestamp(task['timestamp'], LONDON).date().isoformat()


def identity(title):
    title = re.sub(r'\(\s*\d+\s*%\s*\)|\b(?:is|submission|deadline|due|on|by|the|date)\b', ' ', title, flags=re.I)
    return clean(re.sub(r'[^\w]+', ' ', title.lower()))


def rows(soup):
    """Use event/date columns from the same row. Never carry dates across rows."""
    for table in reversed(soup.find_all('table')):
        date_header = r'date|(?:submission )?deadline|due date|submission date|日期|截止日期|提交日期'
        headers = {}
        for tr in table.find_all('tr'):
            cells = [clean(td.get_text(' ', strip=True)) for td in tr.find_all(['th','td'], recursive=False)]
            if not cells:
                continue
            if any(re.fullmatch(date_header, x, re.I) for x in cells):
                headers = {x.lower(): i for i, x in enumerate(cells)}
                continue
            def column(pattern, fallback):
                return next((i for name, i in headers.items() if re.fullmatch(pattern, name)), fallback)
            di = column(date_header, 0)
            ei = column('event|task|assessment|activity|assignment|deliverable|事项|任务', 0 if di else 1)
            if max(di, ei) >= len(cells) or di == ei:
                continue
            title = cells[ei]
            match = DATE.search(cells[di])
            if match and not GAP.fullmatch(CLOCK.sub(' ', cells[di][:match.start()]+' '+cells[di][match.end():])):
                continue
            if not match and not PARTIAL_DATE.fullmatch(cells[di]):
                continue
            if not title or EXCLUDE.search(re.sub(r'\bfor formative feedback\b','',title,flags=re.I)):
                continue
            if column('date|日期', -1) == di or not headers:
                if not re.search(r'\b(?:submission|submit|due|deadline|survey closes|quiz closes)\b|提交|截止', title, re.I):
                    continue
                if not WORK.search(title) and not re.search('survey closes|quiz closes', title, re.I):
                    continue
            ti = column('time|时间', -1)
            time_cell = cells[ti] if 0 <= ti < len(cells) else ''
            evidence = ' · '.join(x for x in cells if x and x != '-')
            clock = CLOCK.search(time_cell) or CLOCK.search(cells[di])
            if not clock:
                for x in cells:
                    clock = CLOCK.search(x)
                    if clock and re.search(r'[\s:](?:by|before|at)\s*$', ' '+x[:clock.start()], re.I):
                        break
                    clock = None
            yield title, evidence, match, clock, cells[di]
        table.decompose()


def lines(soup):
    for block in soup.find_all(['p','br','li','div','h2','h3','h4']):
        block.insert_before('\n')
        block.insert_after('\n')
    text = re.sub(r'(?<=\d)\s+(st|nd|rd|th)\b', r'\1', soup.get_text(' '), flags=re.I)
    lines = [clean(line) for line in text.splitlines() if clean(line)]
    for i, line in enumerate(lines):
        if ACTION.search(line) and not DATE.search(line) and i+1 < len(lines) and DATE.search(lines[i+1]):
            line += ' '+lines[i+1]
        yield line


def prose(soup, section, fallback):
    for line in lines(soup):
        for match in DATE.finditer(line):
            before = line[max(0, match.start()-150):match.start()]
            after = line[match.end():match.end()+55]
            cue = next(reversed(list(ACTION.finditer(before))), None)
            if not cue:
                continue
            prefix, gap = before[:cue.start()], before[cue.end():]
            clock = CLOCK.search(gap)
            if not GAP.fullmatch(CLOCK.sub(' ', gap)):
                continue
            if not clock:
                candidate = CLOCK.search(after)
                if candidate and GAP.fullmatch(after[:candidate.start()]):
                    clock = candidate
            phrase = re.split(r'[;。!?]|\.\s+|\bdeadlines\s*:', prefix, flags=re.I)[-1].strip(' :,–-')
            # A preceding hand-out date can occur on the same line as a submission.
            previous = list(DATE.finditer(phrase))
            if previous:
                phrase = phrase[previous[-1].end():].strip(' :,–-')
            if EXCLUDE.search(phrase+' '+cue.group()):
                continue
            if not WORK.search(phrase+' '+cue.group()) and not WORK.search(section):
                continue
            # A named deliverable before "is due" distinguishes concurrent submissions.
            title = re.sub(r'\s*(?:\(\s*\d+%\s*\))?\s*(?:\bis|\bare)?\s*$', '', phrase, flags=re.I)
            if not WORK.search(title) or len(title)>95 or DATE.search(title):
                title = fallback
            value = line[match.start():match.end()]
            evidence = clean(before[cue.start():]+value+after)
            yield title, line, match, clock, evidence


def section_candidates(section, course, warnings):
    name = section.get('name') or '课程说明'
    modules = [m for m in section.get('modules',[]) if m.get('uservisible') is not False and m.get('visible',1)]
    code = re.match(r'[a-zA-Z]+\d{3,}', course.get('shortname') or course['fullname'])
    fallback = (code.group()+' ' if code else '') + ('Coursework' if name.lower().strip() in ('assessment','assessments','coursework') else name)
    documents = [(SOURCE, section.get('summary') or '', None, fallback)]
    for m in modules:
        if m.get('modname') in ('label','page','resource','assign','coursework','quiz','workshop'):
            documents.append((LABEL, m.get('description') or '', m, m.get('name') or fallback))
    for origin, html, module, default in documents:
        if not html or not re.search(r'20\d\d|<table', html, re.I):
            continue
        soup = BeautifulSoup(html, 'html.parser')
        for tag in reversed(soup.select('script,style,[hidden],[aria-hidden=true],[style]')):
            if tag.name in ('script','style') or tag.has_attr('hidden') or tag.get('aria-hidden')=='true' or re.search(
                    r'(?:display\s*:\s*none|visibility\s*:\s*hidden)', tag.get('style',''), re.I):
                tag.decompose()
        candidates = [(title, text, date, clock, text, TABLE, label)
                      for title,text,date,clock,label in rows(soup)]
        candidates.extend((*item, origin, '') for item in prose(soup, name, default))
        for title,text,date,clock,context,source,label in candidates:
            try:
                when = timing(parse_day(date), clock, context) if date else dict(timestamp=None, pendingWhen=label)
            except (ValueError, OverflowError):
                warnings.append(f'{name} · 日期或时区有歧义，请核对原文。')
                continue
            detail = clean(soup.get_text(' ',strip=True)) if source != TABLE else text
            if len(detail)>700 or len(candidates)>1:
                detail = text
            location = f"course/view.php?id={course['id']}#section-{section.get('section',0)}"
            if module:
                location = f"mod/{module['modname']}/view.php?id={module['id']}" if module['modname']!='label' else location
            yield dict(**when, name=title, description=detail, section=name, sectionId=section['id'],
                       source=source, location=location, originModule=module and module['id'], evidence=text)


def add_text_deadlines(tasks, course, candidates, coverage, base_url, image):
    """Prefer official activities and precise table rows over a prose restatement."""
    cid = course['id']
    official = [t for t in tasks.values() if str(t.get('courseId'))==str(cid) and t.get('type') in
                ('assign','coursework','quiz','workshop','choice','survey') and t['category'] in ('action','deadline')]
    added = []
    for c in sorted(candidates, key=lambda c:(not c['timestamp'], c['source']!=TABLE)):
        title = c['name']
        same_section = [t for t in official if t.get('section')==c['section']]
        matches = [t for t in official if (c['originModule'] and t.get('moduleId')==c['originModule'])
                   or (identity(title) and identity(t['name'])==identity(title))]
        generic = re.fullmatch(r'(?:[a-z]+\d{3,}\s+)?(?:assessment|coursework|assignment)'
                               r'(?:\s+(?:submission deadline|deadline(?: for submission)?))?[.!]?',title,re.I)
        if not matches and generic and deadline_day(c):
            matches = [t for t in same_section if deadline_day(t)==deadline_day(c)
                       and t['type'] in ('assign','coursework')]
        if not matches and generic:
            matches = [t for t in same_section if t['type']=='coursework']
            if not matches and len(same_section)==1 and same_section[0]['type']=='assign':
                matches = same_section
        if len(matches)==1:
            target = matches[0]
            if target.get('timestamp') or target.get('dueDay') or c.get('pendingWhen'):
                if deadline_day(c) and (deadline_day(target)!=deadline_day(c) or c['timestamp'] and target.get('timestamp')!=c['timestamp']):
                    coverage['warnings'].append(f"{c['section']} · 说明与活动时间不一致，以正式活动为准。")
                continue
            target.update({k:c[k] for k in ('timestamp','dueDay','dayStart','dayEnd') if k in c})
            target.update(category='deadline',dateLabel='提交截止',dateEvidence=c['evidence'])
            target['sources'].append(c['source'])
            target['_html'].append('<p>'+escape(c['evidence'])+'</p>')
            continue
        # A welcome page often repeats a named item from a different section's
        # timetable without the clock. Generic headings cannot identify it.
        if any((t['sectionId']==c['sectionId'] or (not generic and identity(title))) and
               identity(t['name'])==identity(title) and
               deadline_day(t)==deadline_day(c) and t.get('pendingWhen')==c.get('pendingWhen') and
               (not c['timestamp'] or t['timestamp']==c['timestamp']) for t in added):
            continue
        key = f"section:{cid}:{c['sectionId']}:"+hashlib.sha256(
            (identity(title)+'|'+str(c['originModule'] or '')).encode()).hexdigest()[:14]
        if key in tasks:
            key += ':'+str(c['timestamp'] or c.get('dueDay') or c.get('pendingWhen'))
        survey = 'survey closes' in title.lower()
        task = {k:v for k,v in c.items() if k not in ('source','location','originModule','evidence')}
        task.update(id=key, courseId=cid, course=course['fullname'], image=image, type='survey' if survey else 'coursework',
                    category='action' if c.get('pendingWhen') else 'deadline',
                    dateLabel='活动关闭' if survey else '提交截止', dateEvidence=c['evidence'],
                    url=base_url+'/'+c['location'], sources=[c['source']], completed=False, completionKnown=False,
                    moduleId=c['originModule'], schedule=[], eventIds=[], _html=['<p>'+escape(c['description'])+'</p>'],
                    _attachments=[])
        tasks[key] = task
        added.append(task)
        coverage['tasks']+=1
