import React, { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2, Edit2, Key } from 'lucide-react';
import { deleteRouterToken } from '../../api';
import { useRouter } from './RouterLayout';
import { useNavigate } from 'react-router-dom';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useAuth } from '../../AuthContext';
import { TokenUserBadge } from '../../components/TokenUserBadge';
import { useUserNames } from '../../hooks/useUserNames';

export function RouterTokenTab() {
  const { t } = useTranslation();
  const { router, setRouter } = useRouter();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canWrite = can('token:write') || can('router:write');
  const userNames = useUserNames();
  if (!router) return null;

  const [loading, setLoading] = useState(false);
  const [_err, setErr] = useState('');
  const [confirmState, setConfirmState] = useState<{ message: string; onConfirm: () => void } | null>(null);

  const tokens = router.tokens || [];

  // ── Helpers ───────────────────────────────────────────────────────────────────

  function openCreate() {
    navigate(`/dashboard/routers/${router!.id}/token/new`);
  }

  function openEdit(tokenId: string) {
    navigate(`/dashboard/routers/${router!.id}/token/${tokenId}`);
  }

  function handleDelete(tokenId: string, snippet: string) {
    setConfirmState({
      message: t('routers.token.revokeConfirm', { snippet }),
      onConfirm: async () => {
        setConfirmState(null);
        setErr(''); setLoading(true);
        /* v8 ignore next */
        if (!router) return;
        try {
          await deleteRouterToken(router.id, tokenId);
          /* v8 ignore next */
          setRouter(p => p ? { ...p, tokens: p.tokens?.filter(tk => tk.id !== tokenId) || [] } : p);
        } catch (e) { setErr(e instanceof Error ? e.message : t('routers.token.errors.deleteFailed')); }
        finally { setLoading(false); }
      },
    });
  }



  // ── RENDER ─────────────────────────────────────────────────────────────────

  return (
    <>
      {canWrite && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 20 }}>
          <button className="btn btn-primary" onClick={openCreate} disabled={loading}>
            <Plus size={16} /> {t('routers.token.newButton')}
          </button>
        </div>
      )}

      {
        tokens.length === 0 ? (
          <div className="empty-state">
            <Key size={36} />
            <p>{t('routers.token.empty')}</p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {tokens.map(token => (
              <div key={token.id} style={{
                background: 'var(--bg-surface)', border: '1px solid var(--border)',
                borderRadius: 8, padding: '16px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                gap: 16
              }}>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Key size={16} style={{ color: 'var(--text-muted)' }} />
                      <span className="mono" style={{ fontSize: '1rem', fontWeight: 500, color: 'var(--text-primary)' }}>
                        {token.tokenSnippet}<span style={{ opacity: 0.5 }}>••••••••</span>
                      </span>
                    </div>
                    <TokenUserBadge userId={token.userId} names={userNames} />
                    {token.models && token.models.length > 0 && (
                      <span style={{
                        display: 'flex', alignItems: 'center', gap: 4,
                        background: 'rgba(56, 189, 248, 0.1)', color: '#38bdf8',
                        padding: '2px 8px', borderRadius: 12, fontSize: '0.7rem', fontWeight: 600, border: '1px solid rgba(56, 189, 248, 0.2)'
                      }}>
                        {t('routers.token.budgetOverrides')}
                      </span>
                    )}
                  </div>

                  {token.models?.some(m => m.limitsMode && m.limitsMode !== 'replace') && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                      {token.models.filter(m => m.limitsMode && m.limitsMode !== 'replace').map(m => (
                        <span key={`mode-${m.modelId}`} style={{
                          background: 'var(--surface-active)', border: '1px solid var(--border)',
                          padding: '2px 10px', borderRadius: 12, fontSize: '0.75rem', color: 'var(--text-secondary)'
                        }}>
                          {m.modelId}: {t(`routers.token.edit.limitsMode${m.limitsMode![0]!.toUpperCase()}${m.limitsMode!.slice(1)}`)}
                        </span>
                      ))}
                    </div>
                  )}

                  {(token.labels?.length || token.scopes?.length || (token.tags && Object.keys(token.tags).length > 0)) && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {token.labels?.map(l => (
                        <span key={l} style={{
                          background: 'var(--surface-active)', border: '1px solid var(--border)',
                          padding: '2px 10px', borderRadius: 12, fontSize: '0.75rem', color: 'var(--text-secondary)'
                        }}>
                          {l}
                        </span>
                      ))}
                      {token.scopes?.map(s => (
                        <span key={`scope-${s}`} style={{
                          background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.2)',
                          padding: '2px 10px', borderRadius: 12, fontSize: '0.75rem', color: 'var(--text-secondary)',
                          fontFamily: 'monospace'
                        }}>
                          {s}
                        </span>
                      ))}
                      {token.tags && Object.entries(token.tags).map(([k, v]) => (
                        <span key={k} style={{
                          background: 'rgba(139,92,246,0.08)', border: '1px solid rgba(139,92,246,0.2)',
                          padding: '2px 10px', borderRadius: 12, fontSize: '0.75rem', color: 'var(--text-secondary)',
                          fontFamily: 'monospace'
                        }}>
                          {k}={v}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
                  <div style={{ textAlign: 'right', display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t('routers.token.created')}</span>
                    <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                      {new Date(token.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}
                    </span>
                  </div>
                  <div style={{ textAlign: 'right', display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t('routers.token.lastUsed')}</span>
                    <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                      {token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : <span style={{ color: 'var(--text-muted)' }}>{t('profile.tokens.neverUsed')}</span>}
                    </span>
                  </div>
                  <div style={{ textAlign: 'right', display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t('routers.token.expires')}</span>
                    <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                      {token.expiresAt ? new Date(token.expiresAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : t('routers.token.never')}
                    </span>
                  </div>
                  {canWrite && <div style={{ display: 'flex', gap: 8 }}>
                    <button className="btn-icon" onClick={() => openEdit(token.id)} disabled={loading} title={t('routers.token.editTitle')}>
                      <Edit2 size={16} />
                    </button>
                    <button className="btn-icon danger" onClick={() => handleDelete(token.id, token.tokenSnippet || '')} disabled={loading} title={t('routers.token.revokeTitle')}>
                      <Trash2 size={16} />
                    </button>
                  </div>}
                </div>
              </div>
            ))}
          </div>
        )
      }
      {confirmState && (
        <ConfirmDialog
          message={confirmState.message}
          onConfirm={confirmState.onConfirm}
          onCancel={() => setConfirmState(null)}
        />
      )}
    </>
  );
}

// ── Shared: label input widget ─────────────────────────────────────────────────

export function LabelInput({ labels, setLabels, input, setInput, allLabels = [] }: {
  labels: string[]; setLabels: (l: string[]) => void;
  input: string; setInput: (v: string) => void;
  allLabels?: string[];
}) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  function addLabel(raw: string) {
    const val = raw.trim();
    if (val && !labels.includes(val)) {
      setLabels([...labels, val]);
    }
    setInput('');
    setIsOpen(false);
  }

  const suggestions = allLabels.filter(l => !labels.includes(l) && l.toLowerCase().includes(input.toLowerCase()));
  const exactMatch = allLabels.some(l => l.toLowerCase() === input.trim().toLowerCase()) || labels.some(l => l.toLowerCase() === input.trim().toLowerCase());
  const showCreateOption = input.trim() !== '' && !exactMatch;

  return (
    <div ref={wrapperRef} style={{ position: 'relative' }}>
      <div style={{
        display: 'flex', flexWrap: 'wrap', gap: 6,
        padding: '8px 12px', background: 'var(--bg-surface)', border: '1px solid var(--border)',
        borderRadius: 6, minHeight: 42, alignItems: 'center', cursor: 'text'
      }}
        onClick={(e) => {
          const target = e.currentTarget.querySelector('input');
          /* v8 ignore next */
          if (target) {
            target.focus();
            setIsOpen(true);
          }
        }}
      >
        {labels.map(label => (
          <span key={label} style={{
            display: 'flex', alignItems: 'center', gap: 4,
            background: 'var(--surface-active)', border: '1px solid var(--border)',
            padding: '2px 8px', borderRadius: 12, fontSize: '0.8rem',
          }}>
            {label}
            <button type="button" onClick={(e) => {
              e.stopPropagation();
              setLabels(labels.filter(l => l !== label));
            }}
              style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, display: 'flex', lineHeight: 1 }}>
              ×
            </button>
          </span>
        ))}
        <input
          type="text" value={input}
          placeholder={labels.length === 0 ? t('routers.token.labelInput.placeholder') : ''}
          onChange={e => {
            setInput(e.target.value);
            setIsOpen(true);
          }}
          onFocus={() => setIsOpen(true)}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              if (input.trim()) {
                addLabel(input);
              }
            } else if (e.key === 'Backspace' && input === '' && labels.length > 0) {
              setLabels(labels.slice(0, -1));
            }
          }}
          style={{
            background: 'transparent', border: 'none', color: 'var(--text-primary)',
            outline: 'none', flex: 1, minWidth: 140, fontSize: '0.85rem', padding: 0,
          }}
        />
      </div>

      {isOpen && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 100,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 6, boxShadow: '0 8px 32px rgba(0,0,0,0.5)', maxHeight: 200, overflowY: 'auto'
        }}>
          {suggestions.length > 0 && suggestions.map(label => (
            <div key={label} onClick={() => addLabel(label)} style={{
              padding: '8px 12px', fontSize: '0.85rem', cursor: 'pointer', color: 'var(--text-primary)',
              borderBottom: '1px solid var(--border)'
            }}
              onMouseEnter={e => e.currentTarget.style.background = 'var(--surface-active)'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
            >
              {label}
            </div>
          ))}

          {showCreateOption && (
            <div onClick={() => addLabel(input)} style={{
              padding: '8px 12px', fontSize: '0.85rem', cursor: 'pointer', color: 'var(--primary)',
            }}
              onMouseEnter={e => e.currentTarget.style.background = 'var(--surface-active)'}
              onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
            >
              {t('routers.token.labelInput.createPrefix')} <span style={{ fontWeight: 600 }}>"{input}"</span>
            </div>
          )}

          {suggestions.length === 0 && !showCreateOption && (
            <div style={{ padding: '8px 12px', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              {t('routers.token.labelInput.noMatches')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
