#!/usr/bin/env python3
"""Write how-light.svg and how-dark.svg, the README's "How it works" picture. Run: python3 .github/readme/how.py"""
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

for name, c in THEMES.items():
    body = [box(4, 260, 'Claude Code', ['or Codex, Cursor,', 'a terminal ...'], c),
            box(400, 280, 'Dalan', ['on your computer', 'the list of jobs', 'what may be read'], c, mid=True),
            box(816, 260, 'Muse or ChatGPT', ['on their own computers', 'and your plan there'], c),
            arrow(270, 394, 105, 'a job', c), arrow(394, 270, 150, 'the result', c, False),
            arrow(810, 686, 105, 'takes the job', c), arrow(810, 686, 150, 'sends it back', c, False)]
    (HERE / f'how-{name}.svg').write_text(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 250" {FONT} role="img" aria-label="Claude Code sends a job to Dalan on your computer; Muse or ChatGPT takes it and sends the result back">\n' + '\n'.join(body) + '\n</svg>\n')
