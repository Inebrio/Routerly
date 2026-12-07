// Fixed repository of the cache bench: the same files for every run, so every run sends the same context.
// tokenize() has an off-by-one: the last token of a line is lost.

export function tokenize(source) {
  const tokens = [];
  let current = '';
  for (let i = 0; i < source.length - 1; i++) {
    const char = source[i];
    if (char === ' ') {
      if (current) tokens.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parse(source) {
  return source.split('\n').filter(Boolean).map((line) => tokenize(line));
}
