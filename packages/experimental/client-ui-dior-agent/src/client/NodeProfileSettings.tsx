/** Per-node provider profile and explicit verification editors. */

import { useEffect, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { DiorContractProvider, DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {
  DiorConfigureVerificationRequest,
  DiorControllerView,
  DiorProviderProfileSnapshot,
  DiorUpdateNodeProfileRequest,
  DiorVerificationSpec,
} from './controller-contract.ts'
import css from './NodeProfileSettings.module.css'

/** Profile and verification mutation callbacks owned by the controller adapter. */
export interface NodeProfileSettingsInjected {
  readonly onSaveProfile: (request: DiorUpdateNodeProfileRequest) => void | Promise<void>
  readonly onSaveVerification: (request: DiorConfigureVerificationRequest) => void | Promise<void>
}

/** Complete settings editor props. */
export interface NodeProfileSettingsProps extends PropsLocale<'dior-agent'>, NodeProfileSettingsInjected {
  readonly view: DiorControllerView
  readonly expectedRevision: number
  readonly pending: boolean
}

interface ProfileDraft {
  readonly provider: DiorContractProvider
  readonly model: string
  readonly reasoningEffort: string
}

interface VerificationDraft {
  readonly workspacePath: string
  readonly worktreePath: string
  readonly repoIdentity: string
  readonly head: string
  readonly branch: string
}

function profileDraft(profile: DiorProviderProfileSnapshot): ProfileDraft {
  return {
    provider: profile.provider,
    model: profile.model,
    reasoningEffort: profile.reasoningEffort,
  }
}

function verificationDraft(spec: DiorVerificationSpec | undefined): VerificationDraft {
  return {
    workspacePath: spec?.workspacePath ?? '',
    worktreePath: spec?.worktreePath ?? '',
    repoIdentity: spec?.expected.repoIdentity ?? '',
    head: spec?.expected.head ?? '',
    branch: spec?.expected.branch ?? '',
  }
}

function verificationValue(
  draft: VerificationDraft,
  previous: DiorVerificationSpec | undefined,
): DiorVerificationSpec {
  return {
    workspacePath: draft.workspacePath.trim(),
    worktreePath: draft.worktreePath.trim(),
    expected: {
      repoIdentity: draft.repoIdentity.trim(),
      head: draft.head.trim(),
      branch: draft.branch.trim() === '' ? null : draft.branch.trim(),
    },
    artifacts: previous?.artifacts ?? [],
  }
}

function Field({ label, value, onChange, placeholder, disabled = false }: {
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly placeholder?: string
  readonly disabled?: boolean
}): ReactNode {
  return (
    <label className={css.field}>
      <span>{label}</span>
      <input
        type="text"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => { onChange(event.target.value) }}
      />
    </label>
  )
}

/**
 * Narrow the draft an editable field is changing.
 *
 * The model and reasoning inputs render disabled whenever no node is selected,
 * so a change event only ever reaches a present draft.
 * @param draft - current profile draft.
 * @returns the same draft, proven present.
 */
function requireDraft(draft: ProfileDraft | undefined): ProfileDraft {
  /* v8 ignore next -- both editable fields are disabled while the draft is absent; a disabled input emits no change. */
  if (draft === undefined) throw new Error('profile draft is absent')
  return draft
}

/** The provider is catalog-owned, so it is shown rather than edited. */
function ReadOnlyField({ label, value }: {
  readonly label: string
  readonly value: string
}): ReactNode {
  return (
    <label className={css.field}>
      <span>{label}</span>
      <input type="text" value={value} disabled readOnly />
    </label>
  )
}

/**
 * Render settings forms whose writes always carry the visible CAS revision.
 *
 * A profile edit is offered only while its node is `pending`; the controller
 * rejects a later edit regardless, so this gate is an affordance, not the
 * enforcement point (AC-009).
 */
export function NodeProfileSettings({
  view, expectedRevision, pending, onSaveProfile, onSaveVerification, t,
}: NodeProfileSettingsProps): ReactNode {
  const firstNode = view.nodes[0]
  const [selectedNodeId, setSelectedNodeId] = useState<DiorNodeId | undefined>(firstNode?.id)
  const selectedNode = view.nodes.find(node => node.id === selectedNodeId) ?? firstNode
  const profileEditable = selectedNode?.status === 'pending'
  const [profile, setProfile] = useState<ProfileDraft | undefined>(
    () => selectedNode === undefined ? undefined : profileDraft(selectedNode.profile),
  )
  const [verification, setVerification] = useState<VerificationDraft>(() => verificationDraft(view.verification))
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setSelectedNodeId(current => view.nodes.some(node => node.id === current) ? current : view.nodes[0]?.id)
    setVerification(verificationDraft(view.verification))
    setSaved(false)
  }, [view.id, view.revision, view.nodes, view.verification])

  useEffect(() => {
    const next = view.nodes.find(node => node.id === selectedNodeId)
    setProfile(next === undefined ? undefined : profileDraft(next.profile))
    setSaved(false)
  }, [selectedNodeId, view.revision, view.nodes])

  const saveProfile = (): void => {
    /* v8 ignore next 2 -- the profile Save button is disabled under this identical condition; a disabled button receives no click. */
    if (selectedNode === undefined || profile === undefined || !profileEditable
      || profile.model.trim() === '' || profile.reasoningEffort.trim() === '') return
    setSaved(false)
    void Promise.resolve(onSaveProfile({
      expectedRevision,
      nodeId: selectedNode.id,
      profile: {
        provider: profile.provider,
        model: profile.model.trim(),
        reasoningEffort: profile.reasoningEffort.trim(),
      },
    })).then(() => { setSaved(true) }, () => { setSaved(false) })
  }

  const saveVerification = (): void => {
    /* v8 ignore next 2 -- the verification Save button is disabled under this identical condition; a disabled button receives no click. */
    if (verification.workspacePath.trim() === '' || verification.worktreePath.trim() === ''
      || verification.repoIdentity.trim() === '' || verification.head.trim() === '') return
    setSaved(false)
    void Promise.resolve(onSaveVerification({
      expectedRevision,
      verification: verificationValue(verification, view.verification),
    })).then(() => { setSaved(true) }, () => { setSaved(false) })
  }

  const profileReady = profile !== undefined
    && profile.model.trim() !== '' && profile.reasoningEffort.trim() !== ''
  const verificationReady = verification.workspacePath.trim() !== '' && verification.worktreePath.trim() !== ''
    && verification.repoIdentity.trim() !== '' && verification.head.trim() !== ''

  return (
    <section className={css.root} aria-label={t('settings.title')}>
      <h2 className={css.title}>{t('settings.title')}</h2>
      <span className={css.revision}>{t('settings.expectedRevision', { revision: expectedRevision })}</span>
      <div className={css.section}>
        <h3>{t('settings.profileTitle')}</h3>
        <label className={css.field}>
          <span>{t('settings.node')}</span>
          <select
            aria-label={t('settings.node')}
            value={selectedNode?.id ?? ''}
            onChange={(event) => { setSelectedNodeId(event.target.value as DiorNodeId) }}
            disabled={pending}
          >
            {view.graphSpec.nodes.map(spec => <option key={spec.id} value={spec.id}>{spec.title}</option>)}
          </select>
        </label>
        <ReadOnlyField label={t('settings.provider')} value={profile?.provider ?? ''} />
        <Field
          label={t('settings.model')}
          value={profile?.model ?? ''}
          disabled={pending || !profileEditable}
          onChange={(value) => { setProfile(current => ({ ...requireDraft(current), model: value })) }}
        />
        <Field
          label={t('settings.reasoning')}
          value={profile?.reasoningEffort ?? ''}
          disabled={pending || !profileEditable}
          onChange={(value) => { setProfile(current => ({ ...requireDraft(current), reasoningEffort: value })) }}
        />
        <Button variant="outline" size="sm" disabled={pending || !profileReady || !profileEditable} onClick={saveProfile}>
          {t('action.save')}
        </Button>
        {!profileEditable && <span className={css.revision} role="note">{t('settings.readOnly')}</span>}
      </div>
      <div className={css.section}>
        <h3>{t('settings.verificationTitle')}</h3>
        <Field label={t('settings.workspacePath')} value={verification.workspacePath} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, workspacePath: value })) }} />
        <Field label={t('settings.worktreePath')} value={verification.worktreePath} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, worktreePath: value })) }} />
        <Field label={t('settings.repoIdentity')} value={verification.repoIdentity} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, repoIdentity: value })) }} />
        <Field label={t('settings.head')} value={verification.head} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, head: value })) }} />
        <Field label={t('settings.branch')} value={verification.branch} placeholder={t('settings.branchPlaceholder')} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, branch: value })) }} />
        <span className={css.artifacts}>{t('settings.artifactsCount', { count: view.verification?.artifacts.length ?? 0 })}</span>
        <Button variant="outline" size="sm" disabled={pending || !verificationReady} onClick={saveVerification}>
          {t('action.save')}
        </Button>
      </div>
      {saved && <span className={css.saved} role="status">{t('settings.saved')}</span>}
    </section>
  )
}
