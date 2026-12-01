import { Download, Plus, Save, Settings, SquareTerminal, Trash2, Unplug } from 'lucide-react';
import { useEffect, useState } from 'react';
import { FORCED_UPGRADE_SINCE } from '@cc-desk-tunnel/protocol';
import type { ClientUpgrade } from './client-upgrade.ts';
import UpgradeProgress from './UpgradeProgress.tsx';
import { thisDevice } from './device.ts';
import { say, useT } from './i18n.ts';
import { GithubMark, openProject, project } from './project.tsx';
import type { ConnectionForm, ConnectionProfile } from './connections.ts';
import type { ReactNode } from 'react';
export type { ConnectionForm } from './connections.ts';
import { useConnectionName } from './shared.ts';

export default function LoginPage({
  form,
  change,
  connecting,
  error,
  upgrade,
  direct,
  upgrading,
  older,
  serviceUpgraded,
  newer,
  showNotes,
  submit,
  cancel,
  openSettings,
  profiles,
  profileId,
  name,
  changeName,
  selectProfile,
  addProfile,
  saveProfile,
  removeProfile,
  notice,
  pool,
}: {
  form: ConnectionForm;
  change: (values: Partial<ConnectionForm>) => void;
  connecting: boolean;
  error: string | null;
  // The version of the installer a service of another version offers this client.
  upgrade: string | null;
  // The service's version, when this client is the older one: its installer can be fetched from the release
  // page instead.
  direct: string | null;
  // Fetches and runs the installer the service holds, or the given version's from the release page, and tells
  // how that goes.
  upgrading: ClientUpgrade;
  // The service's version, when it refused this client as the newer one: it can be asked to upgrade itself.
  older: string | null;
  // The service upgraded itself from `older` and is restarting.
  serviceUpgraded: (from: string) => void;
  // The version the service is at or offers, when it is newer than this client: its notes can be read.
  newer: string | null;
  // Shows what a version changed.
  showNotes: (version: string) => void;
  submit: () => void;
  cancel?: () => void;
  // This computer's own settings, which need no connection.
  openSettings: () => void;
  profiles: ConnectionProfile[];
  profileId: string;
  name: string;
  changeName: (name: string) => void;
  selectProfile: (id: string) => void;
  addProfile: () => void;
  saveProfile: () => void;
  removeProfile: () => void;
  notice: string | null;
  pool: ReactNode;
}) {
  const t = useT();
  const connectionName = useConnectionName();
  const [serviceUpgrade, setServiceUpgrade] = useState<{
    phase: 'running' | 'done' | 'failed';
    text: string;
    // Refused for sessions at work, by a service that can be forced past them.
    forcible?: boolean;
  } | null>(null);
  // A new attempt to connect, by hand or once an upgraded service is back, has its own outcome to tell.
  useEffect(() => {
    if (connecting) setServiceUpgrade(null);
  }, [connecting]);
  function upgradeService(service: string, force = false) {
    if (
      !window.confirm(
        force
          ? t('connection:upgrade.serviceForceConfirm', { service })
          : t('connection:upgrade.serviceConfirm', { service }),
      )
    )
      return;
    setServiceUpgrade({ phase: 'running', text: t('connection:upgrade.serviceRunning') });
    const stop = window.desktop!.onServiceUpgrade(
      (update) =>
        update.detail &&
        setServiceUpgrade({
          phase: 'running',
          text: t('connection:upgrade.serviceStep', { step: say(update.detail) }),
        }),
    );
    void thisDevice()
      .then((device) =>
        window.desktop!.upgradeService({
          url: form.url,
          fingerprint: form.fingerprint,
          token: form.token.trim(),
          deviceName: device.name,
          service,
          ...(force ? { force } : {}),
        }),
      )
      .then(({ version, error, phrase, code }) => {
        if (version) serviceUpgraded(service);
        setServiceUpgrade(
          version
            ? { phase: 'done', text: t('connection:upgrade.serviceDone', { version }) }
            : {
                phase: 'failed',
                text: phrase
                  ? say(phrase, error)
                  : (error ?? t('connection:upgrade.serviceFailed')),
                forcible:
                  code === 'busy' &&
                  service.localeCompare(FORCED_UPGRADE_SINCE, undefined, { numeric: true }) >= 0,
              },
        );
      })
      .catch((error: Error) => setServiceUpgrade({ phase: 'failed', text: error.message }))
      .finally(stop);
  }
  const shownError =
    serviceUpgrade?.phase === 'failed'
      ? serviceUpgrade.text
      : error || (serviceUpgrade?.phase === 'done' ? serviceUpgrade.text : null);
  return (
    <main className="login-page">
      <div className="window-drag" />
      <div className="login-content">
        <div className="brand">
          <SquareTerminal />
          <span>CC Desk Tunnel</span>
          {connectionName && <span className="brand-connection">{connectionName}</span>}
        </div>
        <div className="login-title">
          <h1>{t('connection:login.title')}</h1>
          {form.mode === 'local' && (
            <span className="badge simulation">{t('connection:login.simulation')}</span>
          )}
        </div>
        <p className="login-intro">
          连接你的云端 Claude 工作台。新版服务支持在一个连接中管理多个 Claude 账号。
        </p>
        <div className="login-steps">
          <span>
            <b>1</b>连接服务
          </span>
          <span>
            <b>2</b>登录 Claude 账号
          </span>
          <span>
            <b>3</b>选择本机项目
          </span>
        </div>
        <div className="profile-picker">
          <label>
            代理服务
            <select
              aria-label="代理服务"
              value={profileId}
              disabled={connecting}
              onChange={(event) => selectProfile(event.target.value)}
            >
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="button"
            disabled={connecting || profiles.length >= 50}
            onClick={addProfile}
          >
            <Plus />
            新增代理服务
          </button>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setServiceUpgrade(null);
            submit();
          }}
          className="connection-form"
        >
          <fieldset className="connection-fields" disabled={connecting}>
            <label>
              服务名称
              <input
                value={name}
                maxLength={80}
                onChange={(event) => changeName(event.target.value)}
                required
                placeholder="例如：工作代理服务"
              />
            </label>
            <p className="profile-hint">
              这里保存服务器连接。Claude 账号在连接后的“账号池”页面添加；原有登录和会话会保留。
            </p>
            {window.desktop?.dev && (
              <div
                className="connection-modes"
                role="group"
                aria-label={t('connection:login.mode')}
              >
                <button
                  type="button"
                  aria-pressed={form.mode === 'local'}
                  onClick={() => change({ mode: 'local' })}
                >
                  {t('connection:login.local')}
                </button>
                <button
                  type="button"
                  aria-pressed={form.mode === 'remote'}
                  onClick={() => change({ mode: 'remote' })}
                >
                  {t('connection:login.remote')}
                </button>
              </div>
            )}
            <label>
              {t('connection:login.url')}
              <input
                autoFocus
                type="url"
                value={form.url}
                onChange={(event) => change({ url: event.target.value })}
                required
                spellCheck={false}
              />
            </label>
            {form.mode === 'remote' && (
              <label>
                {t('connection:login.fingerprintOptional')}
                <input
                  aria-label={t('connection:login.fingerprint')}
                  value={form.fingerprint}
                  onChange={(event) => change({ fingerprint: event.target.value })}
                  placeholder={t('connection:login.fingerprintPlaceholder')}
                  spellCheck={false}
                />
              </label>
            )}
            <label>
              {t('connection:login.token')}
              <input
                type="password"
                value={form.token}
                onChange={(event) => change({ token: event.target.value })}
                required
                autoComplete="off"
              />
            </label>
            {window.desktop && (
              <div className="login-options">
                <label>
                  <input
                    type="checkbox"
                    checked={form.remember}
                    onChange={(event) =>
                      change({
                        remember: event.target.checked,
                        autoLogin: event.target.checked && form.autoLogin,
                      })
                    }
                  />
                  {t('connection:login.remember')}
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={form.autoLogin}
                    onChange={(event) =>
                      change({
                        autoLogin: event.target.checked,
                        remember: event.target.checked || form.remember,
                      })
                    }
                  />
                  {t('connection:login.autoLogin')}
                </label>
              </div>
            )}
            <div className="profile-actions">
              <button type="button" className="button" onClick={saveProfile}>
                <Save />
                保存配置
              </button>
              <button
                type="button"
                className="button"
                disabled={profiles.length < 2}
                onClick={removeProfile}
              >
                <Trash2 />
                删除代理服务
              </button>
            </div>
          </fieldset>
          {notice && (
            <p className="profile-hint" role="status">
              {notice}
            </p>
          )}
          {shownError && (
            <p className="error-text" role="alert">
              {shownError}
            </p>
          )}
          <UpgradeProgress upgrade={upgrading} />
          {upgrade && !upgrading.step && (
            <button
              className="button login-submit"
              type="button"
              disabled={connecting}
              onClick={() => upgrading.start()}
            >
              <Download />
              {t('connection:upgrade.client', { version: upgrade })}
            </button>
          )}
          {older && serviceUpgrade?.phase !== 'done' && (
            <button
              className="button login-submit"
              type="button"
              disabled={connecting || serviceUpgrade?.phase === 'running'}
              onClick={() => upgradeService(older)}
            >
              <Download />
              {serviceUpgrade?.phase === 'running'
                ? serviceUpgrade.text
                : t('connection:upgrade.service')}
            </button>
          )}
          {older && serviceUpgrade?.forcible && (
            <button
              className="button login-submit"
              type="button"
              disabled={connecting}
              onClick={() => upgradeService(older, true)}
            >
              <Download />
              {t('connection:upgrade.serviceForce')}
            </button>
          )}
          {newer && (
            <button className="button login-submit" type="button" onClick={() => showNotes(newer)}>
              {t('connection:upgrade.notes', { version: newer })}
            </button>
          )}
          {direct && !upgrading.step && (
            <button
              className="button login-submit"
              type="button"
              disabled={connecting}
              onClick={() => upgrading.start(direct)}
            >
              <Download />
              {upgrade
                ? t('connection:upgrade.fromGithubInstead', { version: direct })
                : t('connection:upgrade.fromGithub', { version: direct })}
            </button>
          )}
          <button className="button primary login-submit" disabled={connecting || !!upgrading.step}>
            <Unplug />
            {connecting ? t('connection:login.connecting') : t('connection:login.connect')}
          </button>
          {connecting && cancel && (
            <button className="button login-submit" type="button" onClick={cancel}>
              {t('common:cancel')}
            </button>
          )}
          <p className="profile-hint">
            只连接选中的服务。使用新版服务端时，账号切换由服务端完成，不需要另填服务器地址。
          </p>
        </form>
        {pool && (
          <details className="legacy-service-pool">
            <summary>多代理服务切换（兼容模式）</summary>
            {pool}
          </details>
        )}
        <div className="login-links">
          <button className="project-link" type="button" onClick={openSettings}>
            <Settings />
            {t('connection:login.localSettings')}
          </button>
          {project.url && (
            <button className="project-link" type="button" onClick={openProject}>
              <GithubMark />
              {project.name}
            </button>
          )}
        </div>
      </div>
    </main>
  );
}
