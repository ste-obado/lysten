import { describe, it, expect } from 'vitest';
import { ocrLooksIncomplete, ocrIsWeak } from './lib.js';

describe('ocrLooksIncomplete: a stem with no options', () => {
  it.each([
    'Question 6\nHow do you correctly encode the string [E315 aed using HTML entities?\nx',
    'Question 6\nHow do you correctly encode the string [E315 aed using HTML entities?\n| X',
    'Question 6\nHow do you correctly encode the string [E315 aed using HTML entities?',
    'Question 13\nWhich is a correct use case for utilizing the Web Storage API?\nO\n0',
  ])('incomplete: %j', (s) => { expect(ocrLooksIncomplete(s)).toBe(true); expect(ocrIsWeak({ confidence: 96, text: s })).toBe(true); });
  it.each([
    // the real LP screenshot from the log: no "?", cut off mid-table, subscripts read as "M,;&"
    'HQ furniture Ltd. manufactures two products, tables & chairs. Both the products have to be processed\nthrough two machines M,;& MM, the total machine-hours available are: 200 hours of M,; and 400 hours\nof Mj respectively. Time in hours required for producing a chair and a table on both the machines is as\nfollows:\n\nM, 7 4',
    // each rule on its own
    'Both machines are used. Time required is as follows:\n\nM, 7 4',
    'Total hours of M,; and M,;& are limited, so find the best mix of products to make today.',
  ])('broken or cut-off OCR is flagged even with no question mark: %j', (s) => { expect(ocrLooksIncomplete(s)).toBe(true); expect(ocrIsWeak({ confidence: 97, text: s })).toBe(true); });
  it.each([
    'Time required is as follows:\nMachine Table Chair\nM1 7 4\nM2 5 5',
    'We sell tables, chairs & desks, and Q&A: is included.',
    'Question 6\nHow do you encode it?\nA. &lt;Comp&gt;\nB. &quot;&lt;&amp;Comp.&gt;&quot;\nC. three',
  ])('clean text is not flagged: %j', (s) => { expect(ocrLooksIncomplete(s)).toBe(false); });
  it.each([
    'Question 13 Why should you avoid deprecated tags like <b> and <font>? A. reserved B. complexity C. use CSS for styling',
    'Question 6\nHow do you encode it?\nA. one\nB. &lt;Comp&gt;\nC. three',
    'Question 6\nWhich is correct?\nsome option text here\nanother option text here',
    'Question 1. Explain the difference between TCP and UDP in detail. Question 2. What is DNS?',
    'What is DNS?',
    'function add(a, b) { return a + b; }',
    'Why did the build fail? The log says the module was not found, which usually means the path is wrong.'.repeat(6),
    '',
  ])('left alone: %j', (s) => { expect(ocrLooksIncomplete(s)).toBe(false); });
});
