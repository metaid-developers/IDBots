import React from 'react';
// @ts-ignore
import SyntaxHighlighter from 'react-syntax-highlighter/dist/esm/prism-light';
// @ts-ignore
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
// @ts-ignore
import prismTypescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript';
// @ts-ignore
import prismJavascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript';
// @ts-ignore
import prismJsx from 'react-syntax-highlighter/dist/esm/languages/prism/jsx';
// @ts-ignore
import prismTsx from 'react-syntax-highlighter/dist/esm/languages/prism/tsx';
// @ts-ignore
import prismJson from 'react-syntax-highlighter/dist/esm/languages/prism/json';
// @ts-ignore
import prismJson5 from 'react-syntax-highlighter/dist/esm/languages/prism/json5';
// @ts-ignore
import prismBash from 'react-syntax-highlighter/dist/esm/languages/prism/bash';
// @ts-ignore
import prismPython from 'react-syntax-highlighter/dist/esm/languages/prism/python';
// @ts-ignore
import prismYaml from 'react-syntax-highlighter/dist/esm/languages/prism/yaml';
// @ts-ignore
import prismToml from 'react-syntax-highlighter/dist/esm/languages/prism/toml';
// @ts-ignore
import prismMarkdown from 'react-syntax-highlighter/dist/esm/languages/prism/markdown';
// @ts-ignore
import prismMarkup from 'react-syntax-highlighter/dist/esm/languages/prism/markup';
// @ts-ignore
import prismCss from 'react-syntax-highlighter/dist/esm/languages/prism/css';
// @ts-ignore
import prismSql from 'react-syntax-highlighter/dist/esm/languages/prism/sql';
// @ts-ignore
import prismGo from 'react-syntax-highlighter/dist/esm/languages/prism/go';
// @ts-ignore
import prismRust from 'react-syntax-highlighter/dist/esm/languages/prism/rust';
// @ts-ignore
import prismC from 'react-syntax-highlighter/dist/esm/languages/prism/c';
// @ts-ignore
import prismCpp from 'react-syntax-highlighter/dist/esm/languages/prism/cpp';
// @ts-ignore
import prismDiff from 'react-syntax-highlighter/dist/esm/languages/prism/diff';

/**
 * Curated Prism grammar bundle loaded lazily when a highlightable fenced code
 * block mounts in the browser. Keeps refractor and all 19 language grammars out
 * of the initial chat chunk.
 */
const PRISM_LANGUAGE_MODULES: Array<[string, unknown]> = [
  ['typescript', prismTypescript],
  ['javascript', prismJavascript],
  ['jsx', prismJsx],
  ['tsx', prismTsx],
  ['json', prismJson],
  ['json5', prismJson5],
  ['bash', prismBash],
  ['python', prismPython],
  ['yaml', prismYaml],
  ['toml', prismToml],
  ['markdown', prismMarkdown],
  ['markup', prismMarkup],
  ['css', prismCss],
  ['sql', prismSql],
  ['go', prismGo],
  ['rust', prismRust],
  ['c', prismC],
  ['cpp', prismCpp],
  ['diff', prismDiff],
];

for (const [name, grammar] of PRISM_LANGUAGE_MODULES) {
  SyntaxHighlighter.registerLanguage(name, grammar);
}

export interface PrismCodeHighlighterProps {
  language: string;
  code: string;
  customStyle: React.CSSProperties;
}

export const PrismCodeHighlighter: React.FC<PrismCodeHighlighterProps> = ({
  language,
  code,
  customStyle,
}) => (
  <SyntaxHighlighter
    style={oneDark}
    language={language}
    PreTag="div"
    customStyle={customStyle}
  >
    {code}
  </SyntaxHighlighter>
);

export default PrismCodeHighlighter;
