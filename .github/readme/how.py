#!/usr/bin/env python3
"""Write how-light.svg and how-dark.svg, the README's "How it works" picture, and how-phone-*.svg, the same from top to bottom. Run: python3 .github/readme/how.py"""
import pathlib
HERE = pathlib.Path(__file__).parent
THEMES = {
    'light': dict(card='#ffffff', line='#d0d7de', text='#1f2328', soft='#59636e', mid='#fff8e1', edge='#d4a72c', arrow='#57606a'),
    'dark': dict(card='#151b23', line='#3d444d', text='#f0f6fc', soft='#9198a1', mid='#2b2410', edge='#d4a72c', arrow='#9198a1'),
}
FONT = "font-family=\"-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif\""

def box(x, w, title, lines, c, mid=False):
    fill, edge = (c['mid'], c['edge']) if mid else (c['card'], c['line'])
    out = [f'<rect x="{x}" y="40" width="{w}" height="170" rx="12" fill="{fill}" stroke="{edge}" stroke-width="2"/>',
           f'<text x="{x + w / 2}" y="82" font-size="24" font-weight="600" fill="{c["text"]}" text-anchor="middle">{title}</text>']
    out += [f'<text x="{x + w / 2}" y="{118 + 28 * i}" font-size="18" fill="{c["soft"]}" text-anchor="middle">{l}</text>' for i, l in enumerate(lines)]
    return '\n'.join(out)

def arrow(x1, x2, y, label, c, above=True):
    d = 1 if x2 > x1 else -1
    return (f'<path d="M{x1} {y}H{x2 - 9 * d}" stroke="{c["arrow"]}" stroke-width="2.5"/>'
            f'<path d="M{x2} {y}l{-12 * d} -7v14z" fill="{c["arrow"]}"/>'
            f'<text x="{(x1 + x2) / 2}" y="{y - 12 if above else y + 28}" font-size="17" fill="{c["text"]}" text-anchor="middle">{label}</text>')

def row(y, title, line, c, mid=False):
    fill, edge = (c['mid'], c['edge']) if mid else (c['card'], c['line'])
    return (f'<rect x="35" y="{y}" width="320" height="78" rx="12" fill="{fill}" stroke="{edge}" stroke-width="1.5"/>'
            f'<text x="195" y="{y + 33}" font-size="19" font-weight="600" fill="{c["text"]}" text-anchor="middle">{title}</text>'
            f'<text x="195" y="{y + 58}" font-size="15" fill="{c["soft"]}" text-anchor="middle">{line}</text>')

def post(x, y1, y2, label, c):
    d = 1 if y2 > y1 else -1
    side, at = ('end', x - 12) if d > 0 else ('start', x + 12)
    return (f'<path d="M{x} {y1}V{y2 - 9 * d}" stroke="{c["arrow"]}" stroke-width="2"/><path d="M{x} {y2}l-6 {-10 * d}h12z" fill="{c["arrow"]}"/>'
            f'<text x="{at}" y="{(y1 + y2) / 2 + 5}" font-size="15" fill="{c["text"]}" text-anchor="{side}">{label}</text>')

SAYS = 'role="img" aria-label="Your coding agent sends a job to Dalan on your computer; a remote subagent takes it and sends the result back"'
for name, c in THEMES.items():
    tall = [row(2, 'Your coding agent', 'the one you work in', c), post(170, 84, 130, 'a job', c), post(220, 130, 84, 'the result', c),
            row(134, 'Dalan', 'on your computer', c, True), post(170, 262, 216, 'takes the job', c).replace('text-anchor="start"', 'text-anchor="end"').replace('x="182"', 'x="158"'), post(220, 262, 216, 'sends it back', c),
            row(266, 'Remote subagents', 'on their own machines, under your accounts', c)]
    (HERE / f'how-phone-{name}.svg').write_text(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 346" {FONT} {SAYS}>\n' + '\n'.join(tall) + '\n</svg>\n')

for name, c in THEMES.items():
    body = [box(4, 260, 'Your coding agent', ['the one you work in,', 'or a terminal'], c),
            box(400, 280, 'Dalan', ['on your computer', 'the list of jobs', 'what may be read'], c, mid=True),
            box(816, 260, 'Remote subagents', ['on their own machines', 'under your accounts'], c),
            arrow(270, 394, 105, 'a job', c), arrow(394, 270, 150, 'the result', c, False),
            arrow(810, 686, 105, 'takes the job', c), arrow(810, 686, 150, 'sends it back', c, False)]
    (HERE / f'how-{name}.svg').write_text(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 250" {FONT} role="img" aria-label="Your coding agent sends a job to Dalan on your computer; a remote subagent takes it and sends the result back">\n' + '\n'.join(body) + '\n</svg>\n')
