"""从 arXiv 标识、文献页或 DOI 提取预印本身份。"""
import re
from urllib.parse import urlsplit

IDENTIFIER = re.compile(r'(\d{4}\.\d{4,5}|[a-z][a-z.-]*/\d{7})(v[1-9]\d*)?', re.I)


def arxiv_identity(value):
    value = str(value or '').strip().lower()
    if value.startswith(('http://', 'https://')):
        url = urlsplit(value)
        if url.netloc in ('arxiv.org', 'www.arxiv.org', 'export.arxiv.org'):
            match = re.fullmatch(r'/(?:abs|pdf)/(.+?)(?:\.pdf)?/?', url.path)
            value = match[1] if match else ''
        elif url.netloc in ('doi.org', 'dx.doi.org'):
            value = url.path.lstrip('/')
        else:
            return '', ''
    match = IDENTIFIER.fullmatch(value.removeprefix('arxiv:').removeprefix('10.48550/arxiv.'))
    return (match[1], match[2] or '') if match else ('', '')
