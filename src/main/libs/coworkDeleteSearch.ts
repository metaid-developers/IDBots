// A literal Python stdin block is a common way for the Twin to recompute
// a worker's table. Keep the shell (including commands after the delimiter)
// and all ambiguous Python text subject to the normal deletion check.
// This is only a classification view. Never run the transformed text.
const pythonStdin = /^(?:cd[ \t]+(?:"[^"$\x60\\]+"|'[^']+'|[\w./-]+)[ \t]+&&[ \t]+)?python(?:3(?:\.\d+)?)?[ \t]+-[ \t]*<<[ \t]*(['"])([A-Za-z_]\w*)\1[ \t]*$/;
const binding = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*=(?!=)/;

export function shellDeleteSearchText(command: string): string {
  if (!command.includes('<<') || command.length > 128 * 1024) return command;
  const lines = command.split('\n');
  const header = pythonStdin.exec(lines[0]);
  if (!header) return command;
  const end = lines.indexOf(header[2], 1);
  if (end < 2) return command;
  const body = lines.slice(1, end).join('\n');
  // No multiline literals or continuations, command execution, mutation
  // helpers or dynamic evaluation. In doubt, keep the original evidence.
  if (/'''|"""|\\\r?\n|\b(?:subprocess|system|popen|exec|eval|compile|remove|rmtree|unlink|rmdir|del|shutil)\b/i.test(body)) {
    return command;
  }

  const bound = new Set<string>();
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim();
    const lhs = binding.exec(line)?.[1];
    if (lhs) {
      for (const name of lhs.split(',').map(s => s.trim())) bound.add(name);
    }
    if (!bound.size) continue;
    // Only a bound name in a plain assignment, value comparison or
    // diagnostic f-string placeholder is an identifier rather than a verb.
    const diagnostic = /^print\(f(?:"[^"\\]*"|'[^'\\]*')\)$/.test(line);
    if (!diagnostic && /['"#\\]/.test(line)) continue;
    lines[i] = line.replace(/\b(?:rm|erase)\b/gi, (word, offset: number) => {
      if (!bound.has(word)) return word;
      if (diagnostic) return line[offset - 1] === '{' && line[offset + word.length] === '}' ? '_' : word;
      if (lhs && offset < lhs.length) return '_';
      return /(?:==|!=)\s*$/.test(line.slice(0, offset)) &&
        /^\s*(?:[,)\]]|$)/.test(line.slice(offset + word.length)) ? '_' : word;
    });
  }
  return lines.join('\n');
}
