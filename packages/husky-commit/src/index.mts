import { readFileSync } from 'fs';
import { COMMIT_TYPES } from './constants/commit.mjs';

// 校验 "type(scope):message" / "type(scope)!:message"（破坏性变更标记）格式，scope 允许中文/字母数字/空格/@/.
const isValidCommitMessage = (message) => {
  const regex = new RegExp(
    `^((${COMMIT_TYPES.join('|')})\\(([\\u4E00-\\u9FA5\\w\\s@.]+)\\))!?:[\\s\\S]*$`
  );
  return regex.test(message);
};

// merge 提交由 git 生成，格式固定，直接放行
const isMergeCommit = (msg) => {
  if (typeof msg !== 'string') return false;
  return msg.startsWith('Merge branch') || msg.startsWith('Merge remote-tracking');
};

export default async function huskyCommit(args = []) {
  const commitMessageFile = args[0];
  if (!commitMessageFile) {
    console.error('Error: Commit message file path is required.');
    console.error('Usage: npx husky-commit <commit-message-file>');
    process.exit(1);
  }

  try {
    const commitMessage = readFileSync(commitMessageFile, 'utf-8').trim();

    if (isValidCommitMessage(commitMessage) || isMergeCommit(commitMessage)) {
      process.exit(0);
    }

    console.error('Error: Commit 格式为："fix(username):message".');
    process.exit(1);
  } catch (error) {
    console.error(`Error reading commit message file: ${error.message}`);
    process.exit(1);
  }
}
