#!/usr/bin/env python3
"""SynthID-Text with a controlled key (ROUT-562 AC7): does the rewrite attenuate the watermark?

  generate  writes samples.jsonl: texts from a small open model, half with a SynthID-Text watermark
            under KEYS below, half without (same prompts, same sampling). Feed the file to run.mjs.
  score     scores texts with the same key: the input of every run.mjs result (watermarked or not)
            and its delivered output, plus any extra JSONL of unwatermarked texts (false positives).

Detector: the SynthID-Text "mean" score (average g-value over the non-repeated context positions,
Dathathri et al., Nature 2024) computed with the transformers implementation of the watermark
(SynthIDTextWatermarkLogitsProcessor.compute_g_values). Unwatermarked text scores ~0.5; the
threshold is the highest score among the unwatermarked texts (empirical false positive rate 0 on
that set; the declared rate is that count over the set size). This is a key we control, not the
production SynthID of Google, nor OpenAI's or Anthropic's watermarks: those stay "not verified".

Requires: torch (CPU is enough), transformers >= 4.46.
Usage:
  python3 synthid.py generate --out samples.jsonl [--n 30] [--model HuggingFaceTB/SmolLM2-360M-Instruct]
  python3 synthid.py score --results <run.mjs out>/results.jsonl [--negatives corpus.jsonl] --out synthid.json
"""
import argparse
import json
import statistics

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, SynthIDTextWatermarkingConfig

# The controlled key: fixed so that generation and scoring agree and the run is reproducible.
KEYS = [654, 400, 836, 123, 340, 443, 597, 160, 57, 29, 590, 639, 13, 715, 468, 990, 966, 226, 324, 585, 118, 504, 402, 721, 845, 287, 31, 742, 98, 711]
NGRAM_LEN = 5
DEFAULT_MODEL = 'HuggingFaceTB/SmolLM2-360M-Instruct'

TOPICS = [
    ('en', 'why regular backups matter for a small business'),
    ('en', 'how a public library can attract teenagers'),
    ('en', 'the benefits of cycling to work in a city'),
    ('en', 'what to check before renting an apartment'),
    ('en', 'how to prepare for a job interview'),
    ('en', 'why sleep matters for students'),
    ('en', 'how a team can run shorter meetings'),
    ('en', 'the history of the bicycle in a few sentences'),
    ('en', 'how to start a vegetable garden on a balcony'),
    ('en', 'why passwords should not be reused'),
    ('en', 'how volunteers help a local food bank'),
    ('en', 'what makes a good user manual'),
    ('en', 'how to plan a weekend trip on a budget'),
    ('en', 'why museums digitise their collections'),
    ('en', 'the role of a project manager'),
    ('it', 'perché è utile fare il backup dei dati'),
    ('it', 'come organizzare una gita scolastica'),
    ('it', 'i vantaggi del lavoro da remoto'),
    ('it', 'come scegliere una bicicletta per la città'),
    ('it', 'perché leggere ogni giorno fa bene'),
    ('it', 'come preparare un colloquio di lavoro'),
    ('it', 'il ruolo della biblioteca in un piccolo comune'),
    ('it', 'come ridurre lo spreco di cibo in casa'),
    ('it', 'perché è importante dormire bene'),
    ('it', 'come scrivere una buona email di lavoro'),
    ('it', 'i benefici del volontariato'),
    ('it', 'come risparmiare energia in ufficio'),
    ('it', 'perché imparare una seconda lingua'),
    ('it', 'come pianificare un trasloco'),
    ('it', 'cosa rende accogliente un quartiere'),
]


def wm_config():
    return SynthIDTextWatermarkingConfig(keys=KEYS, ngram_len=NGRAM_LEN)


def generate(a):
    tok = AutoTokenizer.from_pretrained(a.model)
    tok.padding_side = 'left'
    model = AutoModelForCausalLM.from_pretrained(a.model, dtype=torch.float32)
    model.eval()
    prompts = []
    for lang, topic in TOPICS[: a.n]:
        ask = (f'Write one paragraph of plain prose, about 120 words, on {topic}. No title, no lists, no markdown.'
               if lang == 'en' else
               f'Scrivi un paragrafo di prosa semplice, circa 120 parole, su: {topic}. Niente titolo, elenchi o markdown.')
        prompts.append((lang, topic, tok.apply_chat_template([{'role': 'user', 'content': ask}], tokenize=False, add_generation_prompt=True)))
    out = open(a.out, 'w', encoding='utf-8')
    for wm in (True, False):
        for i in range(0, len(prompts), a.batch):
            batch = prompts[i:i + a.batch]
            enc = tok([p for _, _, p in batch], return_tensors='pt', padding=True)
            torch.manual_seed(a.seed + i)
            kw = {'watermarking_config': wm_config()} if wm else {}
            with torch.no_grad():
                gen = model.generate(**enc, do_sample=True, top_k=40, temperature=0.8, max_new_tokens=a.tokens, pad_token_id=tok.pad_token_id or tok.eos_token_id, **kw)
            for j, (lang, topic, _) in enumerate(batch):
                text = tok.decode(gen[j, enc['input_ids'].shape[1]:], skip_special_tokens=True).strip()
                rec = {'id': f"{'wm' if wm else 'plain'}-{lang}-{i + j:02d}", 'group': 'synthid-wm' if wm else 'synthid-plain', 'lang': lang, 'text': text}
                out.write(json.dumps(rec, ensure_ascii=False) + '\n')
                out.flush()
            print(f"{'wm' if wm else 'plain'} {i + len(batch)}/{len(prompts)}", flush=True)
    out.close()


class Scorer:
    def __init__(self, model_name):
        self.tok = AutoTokenizer.from_pretrained(model_name)
        cfg = wm_config()
        self.proc = cfg.construct_processor(len(self.tok), 'cpu')

    def score(self, text):
        ids = self.tok(text, return_tensors='pt', add_special_tokens=False)['input_ids']
        if ids.shape[1] <= NGRAM_LEN:
            return None
        g = self.proc.compute_g_values(ids)  # [1, positions, depth]
        mask = self.proc.compute_context_repetition_mask(ids)  # [1, positions]
        eos = self.proc.compute_eos_token_mask(ids, self.tok.eos_token_id)[:, NGRAM_LEN - 1:]
        m = (mask * eos).unsqueeze(-1).float()
        n = m.sum() * g.shape[-1]
        return float((g.float() * m).sum() / n) if n > 0 else None


def score(a):
    s = Scorer(a.model)
    rows = [json.loads(l) for l in open(a.results, encoding='utf-8') if l.strip()]
    negatives = []
    for f in a.negatives or []:
        negatives += [json.loads(l)['text'] for l in open(f, encoding='utf-8') if l.strip()]
    plain_inputs = {r['id']: r['input'] for r in rows if r['group'] == 'synthid-plain'}
    neg_scores = [x for x in (s.score(t) for t in list(plain_inputs.values()) + negatives) if x is not None]
    threshold = max(neg_scores)
    per = {}
    for r in rows:
        if r['group'] not in ('synthid-wm', 'synthid-plain'):
            continue
        key = (r['rewriter'], r['group'])
        d = per.setdefault(key, {'in': [], 'out': [], 'out_applied': [], 'in_applied': []})
        si, so = s.score(r['input']), s.score(r['output'])
        if si is None or so is None:
            continue
        d['in'].append(si)
        d['out'].append(so)
        if r['outcome'] == 'applied':
            d['in_applied'].append(si)
            d['out_applied'].append(so)
    det = lambda xs: round(sum(x > threshold for x in xs) / len(xs), 3) if xs else None
    mean = lambda xs: round(statistics.mean(xs), 4) if xs else None
    report = {
        'detector': 'SynthID-Text mean g-value score, transformers g-values, controlled key (KEYS in synthid.py), ngram_len 5, depth 30',
        'tokenizer': a.model,
        'threshold': round(threshold, 4),
        'negatives': len(neg_scores),
        'falsePositiveRate': f'0/{len(neg_scores)} by construction (threshold = max negative score)',
        'negativeScore': {'mean': mean(neg_scores), 'max': round(threshold, 4)},
        'byRewriter': {
            f'{k[0]} | {k[1]}': {
                'requests': len(v['in']),
                'detectedBefore': det(v['in']),
                'detectedAfterDelivered': det(v['out']),
                'applied': len(v['out_applied']),
                'detectedAfterApplied': det(v['out_applied']),
                'meanScoreBefore': mean(v['in']),
                'meanScoreAfterDelivered': mean(v['out']),
                'meanScoreAfterApplied': mean(v['out_applied']),
            } for k, v in sorted(per.items())
        },
    }
    json.dump(report, open(a.out, 'w'), indent=2)
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest='cmd', required=True)
    g = sub.add_parser('generate')
    g.add_argument('--out', required=True)
    g.add_argument('--n', type=int, default=30)
    g.add_argument('--tokens', type=int, default=200)
    g.add_argument('--batch', type=int, default=6)
    g.add_argument('--seed', type=int, default=562)
    g.add_argument('--model', default=DEFAULT_MODEL)
    sc = sub.add_parser('score')
    sc.add_argument('--results', required=True)
    sc.add_argument('--negatives', action='append')
    sc.add_argument('--out', required=True)
    sc.add_argument('--model', default=DEFAULT_MODEL)
    a = p.parse_args()
    (generate if a.cmd == 'generate' else score)(a)
