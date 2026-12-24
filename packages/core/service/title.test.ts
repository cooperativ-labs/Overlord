import { deriveTitleFromInstruction } from '@overlord/contract';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const WIDE = 'a'.repeat(81);

describe('deriveTitleFromInstruction', () => {
  for (const [name, instruction, expected] of [
    ['keeps short text', 'Add retry logic', 'Add retry logic'],
    ['takes only the first line', 'Fix the build\n\nDetails follow.', 'Fix the build'],
    ['skips leading blank lines', '\n \t\n  Fix the build  \nmore', 'Fix the build'],
    ['splits CRLF and CR line endings', 'Fix the build\r\nmore', 'Fix the build'],
    ['splits bare CR line endings', 'Fix the build\rmore', 'Fix the build'],
    ['drops a Markdown heading marker', '## Fix the build\nmore', 'Fix the build'],
    ['skips a heading with no text', '##\nFix the build', 'Fix the build'],
    ['keeps an issue reference', '#64 follow-up', '#64 follow-up'],
    ['keeps mentions and inline formatting', '@docs.md: fix **bold**', '@docs.md: fix **bold**'],
    ['keeps text made only of markers', '##', '##'],
    ['derives nothing from empty text', '', ''],
    ['derives nothing from blank text', ' \n\t\n', ''],
    ['keeps a line at the limit', 'a'.repeat(80), 'a'.repeat(80)],
    ['cuts one very long line', 'a'.repeat(5000), `${'a'.repeat(77)}...`],
    ['cuts just over the limit', WIDE, `${'a'.repeat(77)}...`],
    ['never splits a surrogate pair', `${'a'.repeat(76)}😀${WIDE}`, `${'a'.repeat(76)}...`]
  ] as const) {
    it(name, () => {
      assert.equal(deriveTitleFromInstruction(instruction), expected);
    });
  }
});
