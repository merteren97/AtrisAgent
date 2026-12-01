import { useEffect, useState } from 'react';
import { api, type AgentControls as Controls, type Question } from './api';
import { useI18n } from './i18n';

function QuestionForm({
  agentId,
  question,
  done,
}: {
  agentId: string;
  question: Question;
  done(): void;
}) {
  const [answers, setAnswers] = useState<string[][]>(question.questions.map(() => []));
  const [custom, setCustom] = useState<string[]>(question.questions.map(() => ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  return (
    <form
      className="question-form"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        void api
          .replyQuestion(
            agentId,
            question.id,
            answers.map((selected, index) => [
              ...selected,
              ...(custom[index].trim() ? [custom[index].trim()] : []),
            ]),
          )
          .then(done)
          .catch((cause) => setError(cause.message))
          .finally(() => setBusy(false));
      }}
    >
      {question.questions.map((item, index) => (
        <fieldset key={index} disabled={busy}>
          <legend>{item.question}</legend>
          {item.options.map((option) => (
            <label key={option.label} style={{ minHeight: 44, alignItems: 'center' }}>
              <input
                type={item.multiple ? 'checkbox' : 'radio'}
                name={`question-${question.id}-${index}`}
                checked={answers[index].includes(option.label)}
                onChange={(event) =>
                  setAnswers((previous) =>
                    previous.map((value, i) =>
                      i !== index
                        ? value
                        : item.multiple
                          ? event.target.checked
                            ? [...value, option.label]
                            : value.filter((label) => label !== option.label)
                          : [option.label],
                    ),
                  )
                }
              />
              <span>
                {option.label}
                {option.description && <small>{option.description}</small>}
              </span>
            </label>
          ))}
          {item.custom && (
            <label style={{ display: 'grid', gap: 6 }}>
              Your answer
              <input
                value={custom[index]}
                style={{
                  minHeight: 44,
                  fontSize: 16,
                  padding: '8px 10px',
                  borderRadius: 10,
                  border: '1px solid var(--input-border)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                }}
                onChange={(event) =>
                  setCustom((values) =>
                    values.map((value, i) => (i === index ? event.target.value : value)),
                  )
                }
                maxLength={4000}
              />
            </label>
          )}
        </fieldset>
      ))}
      {error && (
        <p role="alert" className="sheet-error">
          {error}
        </p>
      )}
      <button
        type="submit"
        className="primary-button"
        style={{ minHeight: 44 }}
        disabled={
          busy ||
          answers.some((selected, index) => !selected.length && !custom[index].trim())
        }
      >
        {busy ? 'Sending answer…' : 'Reply to agent'}
      </button>
    </form>
  );
}

export function AgentControls({ agentId }: { agentId: string }) {
  const { t } = useI18n();
  const [controls, setControls] = useState<Controls>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  const load = () =>
    api
      .controls(agentId)
      .then(setControls)
      .catch((cause) => setError(cause.message));

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const refresh = () => {
      if (inFlight) return;
      inFlight = true;
      void api
        .controls(agentId)
        .then((value) => {
          if (active) setControls(value);
        })
        .catch((cause) => {
          if (active) setError(cause.message);
        })
        .finally(() => {
          inFlight = false;
        });
    };
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [agentId]);

  const apply = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      setNotice('Request sent. The state below reflects the desktop confirmation.');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not apply the change.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="remote-controls">
      {error && (
        <p role="alert" className="sheet-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="account-note">
          {notice}
        </p>
      )}
      {!controls && !error && <p className="empty-state">Loading desktop controls…</p>}

      {!!controls?.questions.length && (
        <section>
          <h3>Agent needs your answer ({t('mission.questions')})</h3>
          {controls.questions.map((question) => (
            <QuestionForm
              key={question.id}
              agentId={agentId}
              question={question}
              done={() => {
                void load();
              }}
            />
          ))}
        </section>
      )}

      {controls?.autoApprove && (
        <section>
          <h3>OpenCode permissions</h3>
          <p className="subtle-label" style={{ marginBottom: 10 }}>
            Current: {controls.autoApprove.enabled ? 'Auto-approve enabled' : 'Ask for permissions'}.
            Explicit deny rules still apply.
          </p>
          <button
            type="button"
            className="account-secondary"
            style={{ minHeight: 44 }}
            disabled={busy || !controls.autoApprove.available}
            onClick={() =>
              void apply(() =>
                api.autoApprove(
                  agentId,
                  !controls.autoApprove!.enabled,
                  controls.autoApprove!.enabled,
                ),
              )
            }
          >
            {controls.autoApprove.enabled ? 'Disable auto-approve' : 'Enable auto-approve'}
          </button>
        </section>
      )}

      {controls?.permissions && (
        <section>
          <h3>Codex permissions</h3>
          <p className="subtle-label" style={{ marginBottom: 10 }}>
            Current: {controls.permissions.mode || 'Not verified'}
            {!controls.permissions.available &&
              ` · ${controls.permissions.reason || 'Live session not ready'}`}
          </p>
          <label>
            Permission mode
            <select
              aria-label="Permission mode"
              style={{ minHeight: 44, fontSize: 16 }}
              value={mode || controls.permissions.mode || 'ask-for-approval'}
              onChange={(event) => {
                setMode(event.target.value);
                setConfirmed(false);
              }}
            >
              <option value="ask-for-approval">Ask for approval</option>
              <option value="approve-for-me">Approve for me</option>
              <option value="read-only">Read only</option>
              <option value="full-access">Full access</option>
            </select>
          </label>
          {mode === 'full-access' && (
            <label className="permission-confirm" style={{ minHeight: 44, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              Allow this agent filesystem and network access without ordinary approval prompts.
            </label>
          )}
          <button
            type="button"
            className="account-secondary"
            style={{ minHeight: 44 }}
            disabled={
              busy ||
              !mode ||
              !controls.permissions.available ||
              controls.permissions.applying ||
              (mode === 'full-access' && !confirmed)
            }
            onClick={() => void apply(() => api.permissions(agentId, mode, controls, confirmed))}
          >
            Apply permission mode
          </button>
        </section>
      )}

      {controls && (
        <section>
          <h3>Memory &amp; references</h3>
          {controls.memory.unavailable ? (
            <p className="subtle-label">Conversation memory is unavailable on the desktop.</p>
          ) : controls.memory.nodes.length ? (
            controls.memory.nodes.map((node) => (
              <article className="memory-note" key={node.id}>
                <strong>{node.title}</strong>
                <p>{node.summary}</p>
              </article>
            ))
          ) : (
            <p className="subtle-label">No saved memory for this agent.</p>
          )}
        </section>
      )}
    </div>
  );
}
