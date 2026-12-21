// @ts-expect-error -- 타입 선언이 없는 CI용 스크립트
import { bumpVersion, commitBump, nextVersion, updateDocText } from '../scripts/release.mjs';

describe('release script', () => {
  it('classifies conventional commits', () => {
    expect(commitBump('feat: x')).toBe('minor');
    expect(commitBump('feat(vault): x')).toBe('minor');
    expect(commitBump('fix: x')).toBe('patch');
    expect(commitBump('docs: x')).toBe('none');
    expect(commitBump('ci: x')).toBe('none');
    expect(commitBump('Merge pull request #6 from a/b')).toBe('none');
    expect(commitBump('feat!: x')).toBe('major');
    expect(commitBump('fix: x\n\nBREAKING CHANGE: y')).toBe('major');
  });

  it('bumps versions, keeping breaking changes at minor before 1.0', () => {
    expect(bumpVersion('0.1.0', 'patch')).toBe('0.1.1');
    expect(bumpVersion('0.1.3', 'minor')).toBe('0.2.0');
    expect(bumpVersion('0.1.3', 'major')).toBe('0.2.0');
    expect(bumpVersion('1.2.3', 'major')).toBe('2.0.0');
  });

  it('picks the largest bump and skips releases with nothing to ship', () => {
    expect(nextVersion('0.1.0', ['docs: a', 'fix: b', 'feat: c'])).toBe('0.2.0');
    expect(nextVersion('0.1.0', ['docs: a', 'fix: b'])).toBe('0.1.1');
    expect(nextVersion('0.1.0', ['docs: a', 'ci: b', 'Merge pull request #1'])).toBeNull();
  });

  it('rewrites install URLs and tag mentions in docs', () => {
    const doc = [
      'npm i -g https://github.com/gys316/env-manager/archive/refs/tags/v0.1.0.tar.gz',
      '릴리스 태그(`v0.1.0`)를 설치한다. main은 archive/refs/heads/main.tar.gz',
    ].join('\n');
    expect(updateDocText(doc, '0.2.0')).toBe(
      [
        'npm i -g https://github.com/gys316/env-manager/archive/refs/tags/v0.2.0.tar.gz',
        '릴리스 태그(`v0.2.0`)를 설치한다. main은 archive/refs/heads/main.tar.gz',
      ].join('\n'),
    );
  });
});
