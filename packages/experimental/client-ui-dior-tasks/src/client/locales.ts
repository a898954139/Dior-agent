/** Dior-agent Tasks board copy, with Traditional Chinese as the key-set source. */

/** Dictionary namespace used by this package's browser entries. */
export const NS = 'dior-tasks'

/** Traditional Chinese dictionary. */
export const zh = {
  'action.open': '任務看板',
  'view.title': 'Dior-agent 任務看板',
  'view.aria': 'Dior-agent 跨工作階段任務看板',
  'action.close': '關閉',
  'column.running': '執行中',
  'column.paused': '已暫停',
  'column.complete': '已完成',
  'column.count': '{count} 個任務',
  'column.empty': '沒有任務。',
  'card.session': '工作階段：{title}',
  'card.workflow': '工作流程：{id}',
  'card.revision': '版本 {revision}',
  'card.progress': '{completed} / {total} 個節點已完成',
  'card.currentNode': '目前節點：{id}（{status}）',
  'card.currentNodeStatus.running': '執行中',
  'card.currentNodeStatus.pending': '等待中',
  'card.noCurrentNode': '沒有進行中的節點',
  'card.allNodesComplete': '所有必要節點皆已完成',
  'card.blockedReason': '暫停原因：{reason}',
  'blocked.blocker': '遇到阻礙',
  'blocked.budget-exhausted': '預算用盡',
  'blocked.question': '等待回答',
  'blocked.git-failure': 'Git 操作失敗',
  'blocked.verification-failure': '驗證失敗',
  'blocked.durability-failure': '無法確認持久化狀態',
  'card.workspace': '工作目錄：{cwd}',
  'card.pullRequest': '開啟 Pull Request',
  'card.pullRequestUrl': 'Pull Request：{url}',
  'card.commit': 'Commit {sha}',
} as const

/** Union of all Tasks board dictionary keys. */
export type DiorTasksKey = keyof typeof zh

/** English dictionary; its keys are checked against the Chinese source. */
export const en: Record<DiorTasksKey, string> = {
  'action.open': 'Tasks',
  'view.title': 'Dior-agent Tasks',
  'view.aria': 'Dior-agent cross-session Tasks board',
  'action.close': 'Close',
  'column.running': 'Running',
  'column.paused': 'Paused',
  'column.complete': 'Complete',
  'column.count': '{count} tasks',
  'column.empty': 'No tasks.',
  'card.session': 'Session: {title}',
  'card.workflow': 'Workflow: {id}',
  'card.revision': 'Revision {revision}',
  'card.progress': '{completed} / {total} nodes complete',
  'card.currentNode': 'Current node: {id} ({status})',
  'card.currentNodeStatus.running': 'Running',
  'card.currentNodeStatus.pending': 'Pending',
  'card.noCurrentNode': 'No node in progress',
  'card.allNodesComplete': 'All required nodes complete',
  'card.blockedReason': 'Paused because: {reason}',
  'blocked.blocker': 'Hit a blocker',
  'blocked.budget-exhausted': 'Budget exhausted',
  'blocked.question': 'Waiting on an answer',
  'blocked.git-failure': 'Git operation failed',
  'blocked.verification-failure': 'Verification failed',
  'blocked.durability-failure': 'Could not confirm durable state',
  'card.workspace': 'Workspace: {cwd}',
  'card.pullRequest': 'Open pull request',
  'card.pullRequestUrl': 'Pull request: {url}',
  'card.commit': 'Commit {sha}',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Dior-agent Tasks board copy. */
    'dior-tasks': DiorTasksKey
  }
}
