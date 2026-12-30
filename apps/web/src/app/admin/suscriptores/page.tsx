'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'next/navigation';
import Mailcheck from 'mailcheck';
import { apiClient, ApiError } from '@carp-partners/api-client';
import { Button, Pagination } from '@carp-partners/ui';
import type { AdminUser, AdminUserDetail, UserStatusCounts, CourtesySubscriptionInput, PaymentReminderEntry } from '@carp-partners/api-client';
import { AdminModal } from '@/components/admin/AdminModal';
import { useToast } from '@/context/ToastContext';

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Misma validación que el formulario de login/registro público.
const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fmtDate(iso: string | null | undefined) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('es-ES', {
    day: '2-digit', month: 'short', year: 'numeric',
  });
}

function fmtDateTime(iso: string | null | undefined) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('es-ES', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

// Duración de la sesión (heartbeat periódico mientras la pestaña está
// visible) — null si fue tan corta que no llegó a mandarse ninguno, o si
// es de antes de tener esta funcionalidad.
function fmtSessionDuration(loggedInAt: string, lastSeenAt: string | null): string {
  if (!lastSeenAt) return '—';
  const min = Math.max(0, Math.round((new Date(lastSeenAt).getTime() - new Date(loggedInAt).getTime()) / 60000));
  if (min < 1) return '<1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h} h${m ? ` ${m} min` : ''}`;
}

// Progreso de reproducción (progress_sec) en formato "mm:ss" o "h:mm:ss".
function fmtProgress(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const STATUS_LABELS: Record<string, string> = {
  active:    'Activo',
  trialing:  'Prueba',
  past_due:  'Vencido',
  cancelled: 'Cancelado',
};

const PLAN_LABELS: Record<string, string> = {
  monthly:  'Mensual',
  annual:   'Anual',
  courtesy: 'Cortesía',
};

type SortKey = 'email' | 'plan' | 'status' | 'period_end' | 'created_at';
type SortOrder = 'asc' | 'desc';

// Cabecera de columna clicable — alterna asc/desc si ya es la columna activa,
// o pasa a esa columna en desc si se cambia de columna.
function SortableTh({
  label,
  sortKey,
  currentSort,
  currentOrder,
  onSort,
  className = '',
}: {
  label: string;
  sortKey: SortKey;
  currentSort: SortKey;
  currentOrder: SortOrder;
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = currentSort === sortKey;
  return (
    <th className={`text-left px-4 py-3 text-admin-text-muted font-medium text-xs uppercase tracking-wide ${className}`}>
      <button
        onClick={() => onSort(sortKey)}
        className={`inline-flex items-center gap-1 transition-colors ${active ? 'text-admin-text' : 'hover:text-admin-text'}`}
      >
        {label}
        <span className={active ? 'text-brand-bright' : 'text-admin-text-tertiary'}>
          {active ? (currentOrder === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    </th>
  );
}

// Para las cortesías, "status" se fija a 'active' al otorgarlas y no se
// vuelve a tocar nunca (no hay webhook que las revise, a diferencia de las
// de Stripe) — así que puede seguir diciendo "Activo" mucho después de que
// period_end haya pasado y el usuario ya no tenga acceso real. Este badge
// deriva la etiqueta "Cortesía vencida"/"Cortesía activa" a partir de la
// fecha, puramente en la vista — no escribe ni cambia el campo status.
function StatusBadge({
  status,
  source,
  plan,
  periodEnd,
}: {
  status: string | null;
  source?: 'stripe' | 'courtesy' | null;
  plan?: string | null;
  periodEnd?: string | null;
}) {
  if (!status) return <span className="text-admin-text-tertiary text-xs">—</span>;

  const isCourtesy = source === 'courtesy';
  // Puente para clientes de Stripe reales cuya Subscription todavía no
  // existe (solo un Schedule futuro) — se distingue de una cortesía-regalo
  // real por tener un plan de pago normal en vez de plan='courtesy'.
  const isStripeBridge = isCourtesy && plan !== 'courtesy';
  const expired = isCourtesy && !!periodEnd && new Date(periodEnd) < new Date();

  const label = isStripeBridge
    ? (expired ? 'Stripe · vencido' : 'Stripe · pendiente de activar')
    : isCourtesy
      ? (expired ? 'Cortesía vencida' : 'Cortesía activa')
      : (STATUS_LABELS[status] ?? status);

  const cls = expired
    ? 'bg-[#fdecea] text-[#c0392b]'
    : {
        active:    'bg-[#e7f6ed] text-[#1a8a4a]',
        trialing:  'bg-[#fef3e2] text-[#b45309]',
        past_due:  'bg-[#fdeee0] text-[#c2650a]',
        cancelled: 'bg-admin-border-soft text-admin-text-muted',
      }[status] ?? 'bg-admin-border-soft text-admin-text-muted';

  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold ${cls}`}>
      {label}
    </span>
  );
}

// ─── Formulario reutilizable: elegir duración de una cortesía ────────────────

type DurationChoice = '6m' | '1y' | 'date' | 'indefinite';

function toCourtesyInput(choice: DurationChoice, dateValue: string): CourtesySubscriptionInput | null {
  if (choice === 'indefinite') return { indefinite: true };
  if (choice === '6m') return { durationMonths: 6 };
  if (choice === '1y') return { durationMonths: 12 };
  if (!dateValue) return null;
  return { endDate: new Date(dateValue).toISOString() };
}

function DurationPicker({ choice, onChoice, date, onDate }: {
  choice: DurationChoice; onChoice: (c: DurationChoice) => void;
  date: string; onDate: (d: string) => void;
}) {
  const options: { key: DurationChoice; label: string }[] = [
    { key: '6m', label: '6 meses' },
    { key: '1y', label: '1 año' },
    { key: 'date', label: 'Fecha concreta' },
    { key: 'indefinite', label: 'Indefinido (familiares)' },
  ];
  return (
    <div className="space-y-2">
      <label className="block text-xs font-medium text-admin-text-secondary uppercase tracking-wide">Duración de la cortesía</label>
      <div className="grid grid-cols-2 gap-2">
        {options.map(o => (
          <button
            key={o.key}
            type="button"
            onClick={() => onChoice(o.key)}
            className="px-3 py-2 rounded-md text-[13px] font-medium text-left transition-colors"
            style={{
              background: choice === o.key ? '#fbebe8' : '#fff',
              border: `1px solid ${choice === o.key ? '#68140b' : '#dfe2e6'}`,
              color: choice === o.key ? '#68140b' : '#5a6169',
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
      {choice === 'date' && (
        <input
          type="date"
          value={date}
          onChange={e => onDate(e.target.value)}
          className="w-full bg-white border border-admin-input-border rounded-md px-3 py-2 text-admin-text text-sm
                     focus:outline-none focus:border-brand-bright transition-colors [color-scheme:light]"
        />
      )}
    </div>
  );
}

// ─── Modal: crear suscriptor ──────────────────────────────────────────────────

function CreateSubscriberModal({ open, onClose, onCreated }: {
  open: boolean; onClose: () => void; onCreated: () => void;
}) {
  const { toast } = useToast();
  const [email, setEmail]         = useState('');
  const [name, setName]           = useState('');
  const [passwordMode, setPasswordMode] = useState<'link' | 'password'>('link');
  const [password, setPassword]   = useState('');
  const [choice, setChoice]       = useState<DurationChoice>('6m');
  const [date, setDate]           = useState('');
  const [saving, setSaving]       = useState(false);
  const [error, setError]         = useState('');
  const [link, setLink]           = useState<string | null>(null);
  const [copied, setCopied]       = useState(false);

  const reset = () => {
    setEmail(''); setName(''); setPasswordMode('link'); setPassword('');
    setChoice('6m'); setDate(''); setError(''); setLink(null); setCopied(false);
  };

  const handleClose = () => { reset(); onClose(); };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const courtesy = toCourtesyInput(choice, date);
    if (!courtesy) { setError('Elige una fecha de fin para la cortesía'); return; }

    setSaving(true);
    try {
      const { user, setPasswordToken } = await apiClient.createAdminUser({
        email,
        name: name || undefined,
        password: passwordMode === 'password' ? password : undefined,
      });
      await apiClient.grantCourtesySubscription(user.id, courtesy);

      toast('success', `Suscriptor "${user.email}" creado`);
      onCreated();

      if (setPasswordToken) {
        setLink(`${window.location.origin}/set-password?token=${setPasswordToken}`);
      } else {
        handleClose();
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Error al crear el suscriptor');
    } finally {
      setSaving(false);
    }
  };

  const copyLink = async () => {
    if (!link) return;
    await navigator.clipboard.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <AdminModal
      theme="light"
      title="Crear suscriptor"
      open={open}
      onClose={handleClose}
      footer={
        link ? (
          <Button theme="light" variant="primary" size="md" onClick={handleClose} className="w-full justify-center">Cerrar</Button>
        ) : (
          <>
            {error && (
              <p className="text-[#c0392b] text-sm bg-[#fdecea] border border-[#f7cfc9] rounded px-3 py-2 mb-3">{error}</p>
            )}
            <div className="flex gap-3">
              <Button theme="light" type="submit" form="create-subscriber-form" variant="primary" size="md" loading={saving} className="flex-1 justify-center">
                Crear suscriptor
              </Button>
              <Button theme="light" type="button" variant="ghost" size="md" onClick={handleClose} disabled={saving}>
                Cancelar
              </Button>
            </div>
          </>
        )
      }
    >
      {link ? (
        <div className="space-y-4">
          <div className="flex items-center gap-2 text-[#1a8a4a] text-sm font-medium">
            <i className="ti ti-circle-check-filled text-[18px]" />
            Suscriptor creado
          </div>
          <p className="text-admin-text-secondary text-sm">
            Comparte este enlace para que la persona establezca su contraseña. Caduca en 14 días.
          </p>
          <div className="flex items-center gap-2">
            <input
              readOnly
              value={link}
              className="flex-1 bg-white border border-admin-input-border rounded-md px-3 py-2 text-admin-text-secondary text-xs font-mono"
              onFocus={e => e.target.select()}
            />
            <Button theme="light" variant="ghost" size="sm" onClick={copyLink}>
              {copied ? 'Copiado' : 'Copiar'}
            </Button>
          </div>
        </div>
      ) : (
        <form id="create-subscriber-form" onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1">
            <label className="block text-xs font-medium text-admin-text-secondary uppercase tracking-wide">Email *</label>
            <input
              type="email" required value={email} onChange={e => setEmail(e.target.value)}
              placeholder="persona@ejemplo.com"
              className="w-full bg-white border border-admin-input-border rounded-md px-3 py-2 text-admin-text text-sm
                         placeholder-admin-text-tertiary focus:outline-none focus:border-brand-bright transition-colors"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-xs font-medium text-admin-text-secondary uppercase tracking-wide">Nombre</label>
            <input
              type="text" value={name} onChange={e => setName(e.target.value)}
              placeholder="Nombre completo"
              className="w-full bg-white border border-admin-input-border rounded-md px-3 py-2 text-admin-text text-sm
                         placeholder-admin-text-tertiary focus:outline-none focus:border-brand-bright transition-colors"
            />
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-admin-text-secondary uppercase tracking-wide">Contraseña</label>
            <div className="flex gap-2">
              <button type="button" onClick={() => setPasswordMode('link')}
                className="flex-1 px-3 py-2 rounded-md text-[13px] font-medium transition-colors"
                style={{
                  background: passwordMode === 'link' ? '#fbebe8' : '#fff',
                  border: `1px solid ${passwordMode === 'link' ? '#68140b' : '#dfe2e6'}`,
                  color: passwordMode === 'link' ? '#68140b' : '#5a6169',
                }}
              >
                Generar enlace
              </button>
              <button type="button" onClick={() => setPasswordMode('password')}
                className="flex-1 px-3 py-2 rounded-md text-[13px] font-medium transition-colors"
                style={{
                  background: passwordMode === 'password' ? '#fbebe8' : '#fff',
                  border: `1px solid ${passwordMode === 'password' ? '#68140b' : '#dfe2e6'}`,
                  color: passwordMode === 'password' ? '#68140b' : '#5a6169',
                }}
              >
                Establecerla ahora
              </button>
            </div>
            {passwordMode === 'password' && (
              <input
                type="password" required minLength={8} value={password} onChange={e => setPassword(e.target.value)}
                placeholder="Mínimo 8 caracteres"
                className="w-full bg-white border border-admin-input-border rounded-md px-3 py-2 text-admin-text text-sm
                           placeholder-admin-text-tertiary focus:outline-none focus:border-brand-bright transition-colors"
              />
            )}
            {passwordMode === 'link' && (
              <p className="text-admin-text-tertiary text-xs">
                Se generará un enlace de un solo uso para que la persona elija su propia contraseña.
              </p>
            )}
          </div>

          <DurationPicker choice={choice} onChoice={setChoice} date={date} onDate={setDate} />
        </form>
      )}
    </AdminModal>
  );
}

// ─── Modal: otorgar/extender cortesía sobre un usuario existente ────────────

function CourtesyModal({ user, onClose, onSaved }: {
  user: AdminUser | null; onClose: () => void; onSaved: () => void;
}) {
  const { toast } = useToast();
  const [choice, setChoice] = useState<DurationChoice>('6m');
  const [date, setDate]     = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError]   = useState('');

  useEffect(() => {
    if (user) { setChoice('6m'); setDate(''); setError(''); }
  }, [user]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setError('');
    const courtesy = toCourtesyInput(choice, date);
    if (!courtesy) { setError('Elige una fecha de fin para la cortesía'); return; }

    setSaving(true);
    try {
      await apiClient.grantCourtesySubscription(user.id, courtesy);
      toast('success', `Cortesía actualizada para "${user.email}"`);
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo guardar la cortesía');
    } finally {
      setSaving(false);
    }
  };

  return (
    <AdminModal
      theme="light"
      title="Otorgar / extender cortesía"
      open={!!user}
      onClose={onClose}
      footer={
        user ? (
          <>
            {error && (
              <p className="text-[#c0392b] text-sm bg-[#fdecea] border border-[#f7cfc9] rounded px-3 py-2 mb-3">{error}</p>
            )}
            <div className="flex gap-3">
              <Button theme="light" type="submit" form="courtesy-form" variant="primary" size="md" loading={saving} className="flex-1 justify-center">
                Guardar cortesía
              </Button>
              <Button theme="light" type="button" variant="ghost" size="md" onClick={onClose} disabled={saving}>
                Cancelar
              </Button>
            </div>
          </>
        ) : undefined
      }
    >
      {user && (
        <form id="courtesy-form" onSubmit={handleSubmit} className="space-y-4">
          <div>
            <p className="text-admin-text font-medium text-sm">{user.email}</p>
            {user.name && <p className="text-admin-text-muted text-xs mt-0.5">{user.name}</p>}
            {user.source === 'courtesy' && (
              <p className="text-admin-text-tertiary text-xs mt-2">
                Ya tiene una cortesía {user.period_end ? `hasta el ${fmtDate(user.period_end)}` : 'indefinida'}. Al guardar, se sustituye por la nueva duración.
              </p>
            )}
          </div>

          <DurationPicker choice={choice} onChoice={setChoice} date={date} onDate={setDate} />
        </form>
      )}
    </AdminModal>
  );
}

// ─── Popup de detalle del suscriptor ───────────────────────────────────────────

const PAYMENT_STATUS_LABELS: Record<string, string> = {
  succeeded: 'Cobrado',
  pending:   'Pendiente',
  failed:    'Fallido',
};

function DetailTable({ head, children }: { head: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-admin-border overflow-hidden overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="bg-admin-thead border-b border-admin-border">{head}</tr>
        </thead>
        <tbody className="divide-y divide-admin-border-soft">{children}</tbody>
      </table>
    </div>
  );
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return (
    <th className={`px-3 py-2 text-admin-text-muted font-medium uppercase tracking-wide whitespace-nowrap ${right ? 'text-right' : 'text-left'}`}>
      {children}
    </th>
  );
}

// Formulario inline para corregir el email de un suscriptor (p. ej. un
// error de tecleo en el registro que le deja sin recibir el correo de
// activación) — mismas medidas anti-error que el formulario público de
// registro: campo de confirmación (sin pegar, para forzar a re-teclear) y
// sugerencia de dominio mal escrito con mailcheck, ambas no bloqueantes.
function EditEmailForm({
  userId, currentEmail, onSaved, onCancel,
}: {
  userId: string;
  currentEmail: string;
  onSaved: (newEmail: string) => void;
  onCancel: () => void;
}) {
  const { toast } = useToast();
  const [email, setEmail] = useState(currentEmail);
  const [emailConfirm, setEmailConfirm] = useState('');
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleBlur = () => {
    setSuggestion(null);
    if (!email.trim()) return;
    Mailcheck.run({
      email: email.trim(),
      suggested: (s: { full: string }) => setSuggestion(s.full),
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const trimmed = email.trim();
    if (!EMAIL_FORMAT_RE.test(trimmed)) { setError('El formato del correo electrónico no es válido.'); return; }
    if (trimmed.toLowerCase() !== emailConfirm.trim().toLowerCase()) {
      setError('Los dos correos no coinciden. Revísalos e inténtalo de nuevo.');
      return;
    }
    setSaving(true);
    try {
      await apiClient.updateAdminUserEmail(userId, trimmed);
      toast('success', `Email actualizado a "${trimmed}"`);
      onSaved(trimmed);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo actualizar el email');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-2.5 bg-admin-bg border border-admin-border rounded-lg p-3.5">
      <div>
        <label className="block text-[11px] font-semibold text-admin-text-muted uppercase tracking-wide mb-1">Nuevo email</label>
        <input
          type="email"
          value={email}
          onChange={(e) => { setEmail(e.target.value); setSuggestion(null); }}
          onBlur={handleBlur}
          autoFocus
          className="w-full px-2.5 py-1.5 rounded border border-admin-input-border text-sm text-admin-text bg-white focus:outline-none focus:ring-2 focus:ring-brand-bright/25"
        />
        {suggestion && (
          <p className="mt-1 text-[11.5px] text-admin-text-secondary">
            ¿Quisiste decir{' '}
            <button
              type="button"
              onClick={() => { setEmail(suggestion); setSuggestion(null); }}
              className="font-semibold text-brand-bright hover:underline"
            >
              {suggestion}
            </button>?
          </p>
        )}
      </div>
      <div>
        <label className="block text-[11px] font-semibold text-admin-text-muted uppercase tracking-wide mb-1">Confirmar nuevo email</label>
        <input
          type="email"
          value={emailConfirm}
          onChange={(e) => setEmailConfirm(e.target.value)}
          onPaste={(e) => e.preventDefault()}
          placeholder="Repite el correo"
          className="w-full px-2.5 py-1.5 rounded border border-admin-input-border text-sm text-admin-text bg-white focus:outline-none focus:ring-2 focus:ring-brand-bright/25"
        />
      </div>
      {error && <p className="text-[#c0392b] text-xs">{error}</p>}
      <div className="flex items-center gap-2 pt-0.5">
        <Button theme="light" variant="primary" size="sm" type="submit" disabled={saving}>
          {saving ? 'Guardando…' : 'Guardar'}
        </Button>
        <Button theme="light" variant="secondary" size="sm" type="button" onClick={onCancel} disabled={saving}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}

// Formulario inline para editar el nombre de un suscriptor — igual que el
// email, pero sin confirmación ni mailcheck (no hay riesgo de perder acceso
// a la cuenta por un error de tecleo en el nombre).
function EditNameForm({
  userId, currentName, onSaved, onCancel,
}: {
  userId: string;
  currentName: string;
  onSaved: (newName: string) => void;
  onCancel: () => void;
}) {
  const { toast } = useToast();
  const [name, setName] = useState(currentName);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const trimmed = name.trim();
    if (!trimmed) { setError('El nombre no puede estar vacío.'); return; }
    setSaving(true);
    try {
      await apiClient.updateAdminUserName(userId, trimmed);
      toast('success', `Nombre actualizado a "${trimmed}"`);
      onSaved(trimmed);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo actualizar el nombre');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-2.5 bg-admin-bg border border-admin-border rounded-lg p-3.5">
      <div>
        <label className="block text-[11px] font-semibold text-admin-text-muted uppercase tracking-wide mb-1">Nombre</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          className="w-full px-2.5 py-1.5 rounded border border-admin-input-border text-sm text-admin-text bg-white focus:outline-none focus:ring-2 focus:ring-brand-bright/25"
        />
      </div>
      {error && <p className="text-[#c0392b] text-xs">{error}</p>}
      <div className="flex items-center gap-2 pt-0.5">
        <Button theme="light" variant="primary" size="sm" type="submit" disabled={saving}>
          {saving ? 'Guardando…' : 'Guardar'}
        </Button>
        <Button theme="light" variant="secondary" size="sm" type="button" onClick={onCancel} disabled={saving}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}

// Popup lateral con el historial completo de un suscriptor concreto: TODAS
// sus filas de subscriptions (no solo la vigente, a diferencia de la tabla
// principal), sus cargos reales de Stripe, y su último inicio de sesión —
// no hay tabla de histórico de sesiones, solo el último momento registrado
// (users.last_login_at), así que se muestra tal cual, sin inventar más.
// Informe de conversión: a quién se le ha mandado el recordatorio de "sin
// plan" (desde el botón de la fila) y si se suscribió después. No depende
// de la pestaña activa — incluye también a quien ya se suscribió y por eso
// ha desaparecido de "Sin plan".
function PaymentRemindersModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [data, setData] = useState<PaymentReminderEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setData(null); setLoading(true); setError('');
    apiClient.getPaymentReminders()
      .then((res) => setData(res.reminders))
      .catch((e) => setError(e instanceof ApiError ? e.message : 'No se pudo cargar el informe'))
      .finally(() => setLoading(false));
  }, [open]);

  const converted = data?.filter((r) => r.converted).length ?? 0;

  return (
    <AdminModal theme="light" title="Recordatorios enviados" open={open} onClose={onClose} maxWidth="max-w-2xl">
      {loading ? (
        <p className="text-admin-text-tertiary text-sm py-10 text-center">Cargando…</p>
      ) : error ? (
        <p className="text-[#c0392b] text-sm bg-[#fdecea] border border-[#f7cfc9] rounded px-3 py-2">{error}</p>
      ) : data ? (
        data.length === 0 ? (
          <p className="text-admin-text-tertiary text-sm py-10 text-center">Todavía no se ha enviado ningún recordatorio.</p>
        ) : (
          <div className="space-y-4">
            <p className="text-admin-text-secondary text-sm">
              <span className="font-semibold text-admin-text">{converted}</span> de <span className="font-semibold text-admin-text">{data.length}</span> se han suscrito después de recibir el recordatorio.
            </p>
            <DetailTable head={<><Th>Email</Th><Th>Enviado</Th><Th>Resultado</Th></>}>
              {data.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2 text-admin-text whitespace-nowrap">
                    {r.name || r.email}
                    {r.name && <span className="block text-admin-text-tertiary text-[11px]">{r.email}</span>}
                  </td>
                  <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{fmtDate(r.reminderSentAt)}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {r.converted ? (
                      <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold bg-[#e7f6ed] text-[#1a8a4a]">
                        Se suscribió el {fmtDate(r.subscribedAt)}
                      </span>
                    ) : (
                      <span className="text-admin-text-tertiary text-xs">Sin suscribirse todavía</span>
                    )}
                  </td>
                </tr>
              ))}
            </DetailTable>
          </div>
        )
      ) : null}
    </AdminModal>
  );
}

function SubscriberDetailModal({ userId, onClose, onUpdated }: { userId: string | null; onClose: () => void; onUpdated: () => void }) {
  const [detail, setDetail]   = useState<AdminUserDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState('');
  const [editingEmail, setEditingEmail] = useState(false);
  const [editingName, setEditingName] = useState(false);

  useEffect(() => {
    if (!userId) { setDetail(null); return; }
    setDetail(null); setLoading(true); setError(''); setEditingEmail(false); setEditingName(false);
    apiClient.getAdminUserDetail(userId)
      .then(setDetail)
      .catch((e) => setError(e instanceof ApiError ? e.message : 'No se pudo cargar el detalle'))
      .finally(() => setLoading(false));
  }, [userId]);

  return (
    <AdminModal theme="light" title="Detalle del suscriptor" open={!!userId} onClose={onClose} maxWidth="max-w-2xl">
      {loading ? (
        <p className="text-admin-text-tertiary text-sm py-10 text-center">Cargando…</p>
      ) : error ? (
        <p className="text-[#c0392b] text-sm bg-[#fdecea] border border-[#f7cfc9] rounded px-3 py-2">{error}</p>
      ) : detail ? (
        <div className="space-y-6">
          <div className="flex items-start gap-3">
            {detail.user.avatarUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={detail.user.avatarUrl}
                alt=""
                className="w-12 h-12 rounded-full object-cover border border-admin-border shrink-0"
              />
            )}
            <div className="min-w-0 flex-1">
            {editingEmail ? (
              <EditEmailForm
                userId={detail.user.id}
                currentEmail={detail.user.email}
                onCancel={() => setEditingEmail(false)}
                onSaved={(newEmail) => {
                  setDetail({ ...detail, user: { ...detail.user, email: newEmail } });
                  setEditingEmail(false);
                  onUpdated();
                }}
              />
            ) : (
              <div className="flex items-center gap-2">
                <p className="text-admin-text font-semibold text-[15px]">{detail.user.email}</p>
                <button
                  type="button"
                  onClick={() => setEditingEmail(true)}
                  title="Editar email"
                  className="text-admin-text-tertiary hover:text-brand-bright transition-colors"
                >
                  <i className="ti ti-pencil text-[15px]" />
                </button>
              </div>
            )}
            {editingName ? (
              <div className="mt-1.5">
                <EditNameForm
                  userId={detail.user.id}
                  currentName={detail.user.name ?? ''}
                  onCancel={() => setEditingName(false)}
                  onSaved={(newName) => {
                    setDetail({ ...detail, user: { ...detail.user, name: newName } });
                    setEditingName(false);
                    onUpdated();
                  }}
                />
              </div>
            ) : (
              <div className="flex items-center gap-2 mt-0.5">
                <p className="text-admin-text-muted text-xs">{detail.user.name || 'Sin nombre'}</p>
                <button
                  type="button"
                  onClick={() => setEditingName(true)}
                  title="Editar nombre"
                  className="text-admin-text-tertiary hover:text-brand-bright transition-colors"
                >
                  <i className="ti ti-pencil text-[13px]" />
                </button>
              </div>
            )}
            </div>
          </div>
          {detail.user.stripeCustomerIds.length > 1 && (
            <div
              className="-mt-3 flex items-start gap-2 px-3 py-2 rounded-md text-xs"
              style={{ background: '#fdecea', border: '1px solid #f7cfc9', color: '#c0392b' }}
            >
              <i className="ti ti-alert-triangle text-[14px] mt-[1px] shrink-0" />
              <span>
                Tiene {detail.user.stripeCustomerIds.length} clientes distintos en Stripe con este email
                (WordPress suele crear uno nuevo por alta/ciclo) — el historial de pagos de abajo ya los junta todos,
                pero conviene revisarlo si algo no cuadra.
              </span>
            </div>
          )}

          <div>
            <h3 className="text-admin-text font-semibold text-sm mb-2">Historial de membresía</h3>
            {detail.subscriptions.length === 0 ? (
              <p className="text-admin-text-tertiary text-xs">Sin ninguna suscripción registrada.</p>
            ) : (
              <DetailTable head={<>
                <Th>Plan</Th><Th>Tipo</Th><Th>Inicio</Th><Th>Caducidad</Th><Th right>Importe</Th><Th>Creado</Th>
              </>}>
                {detail.subscriptions.map((s) => (
                  <tr key={s.id}>
                    <td className="px-3 py-2 text-admin-text whitespace-nowrap">{s.plan ? (PLAN_LABELS[s.plan] ?? s.plan) : '—'}</td>
                    <td className="px-3 py-2 text-admin-text-secondary whitespace-nowrap">{s.source === 'stripe' ? 'Stripe' : 'Cortesía'}</td>
                    <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{fmtDate(s.periodStart)}</td>
                    <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{s.periodEnd ? fmtDate(s.periodEnd) : 'Sin caducidad'}</td>
                    <td className="px-3 py-2 text-right text-admin-text tabular-nums whitespace-nowrap">{s.amount != null ? `${s.amount.toFixed(2)} €` : '—'}</td>
                    <td className="px-3 py-2 text-admin-text-tertiary tabular-nums whitespace-nowrap">{fmtDate(s.createdAt)}</td>
                  </tr>
                ))}
              </DetailTable>
            )}
          </div>

          <div>
            <h3 className="text-admin-text font-semibold text-sm mb-2">Historial de pagos</h3>
            {!detail.user.stripeCustomerId ? (
              <p className="text-admin-text-tertiary text-xs">Sin cliente de Stripe asociado.</p>
            ) : detail.payments.length === 0 ? (
              <p className="text-admin-text-tertiary text-xs">Sin cargos registrados en Stripe.</p>
            ) : (
              <DetailTable head={<>
                <Th>Fecha</Th><Th right>Importe</Th><Th>Estado</Th>
                {detail.user.stripeCustomerIds.length > 1 && <Th>Cliente Stripe</Th>}
              </>}>
                {detail.payments.map((p) => (
                  <tr key={p.id}>
                    <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{fmtDateTime(p.created)}</td>
                    <td className="px-3 py-2 text-right text-admin-text tabular-nums whitespace-nowrap">
                      {(p.amount / 100).toLocaleString('es-ES', { style: 'currency', currency: p.currency.toUpperCase() })}
                    </td>
                    <td className={`px-3 py-2 whitespace-nowrap ${!p.refunded && p.status === 'failed' ? 'text-[#c0392b]' : 'text-admin-text-secondary'}`}>
                      {p.refunded ? 'Reembolsado' : (PAYMENT_STATUS_LABELS[p.status] ?? p.status)}
                    </td>
                    {detail.user.stripeCustomerIds.length > 1 && (
                      <td className="px-3 py-2 text-admin-text-tertiary text-[11px] tabular-nums whitespace-nowrap">{p.stripeCustomerId}</td>
                    )}
                  </tr>
                ))}
              </DetailTable>
            )}
          </div>

          <div>
            <h3 className="text-admin-text font-semibold text-sm mb-2">Historial de inicio de sesión</h3>
            {detail.loginHistory.length === 0 ? (
              <p className="text-admin-text-tertiary text-xs">Nunca ha iniciado sesión.</p>
            ) : (
              <DetailTable head={<><Th>Fecha</Th><Th>Duración</Th><Th>País</Th><Th>IP</Th><Th>Navegador</Th></>}>
                {detail.loginHistory.map((l, i) => (
                  <tr key={i}>
                    <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{fmtDateTime(l.loggedInAt)}</td>
                    <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{fmtSessionDuration(l.loggedInAt, l.lastSeenAt)}</td>
                    <td className="px-3 py-2 text-admin-text-secondary whitespace-nowrap">{l.country ?? '—'}</td>
                    <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{l.ipAddress ?? '—'}</td>
                    <td className="px-3 py-2 text-admin-text-tertiary whitespace-nowrap" title={l.userAgent ?? undefined}>
                      {l.browser ?? '—'}
                    </td>
                  </tr>
                ))}
              </DetailTable>
            )}
          </div>

          <div>
            <h3 className="text-admin-text font-semibold text-sm mb-2">Historial de reproducción</h3>
            {detail.watchHistory.length === 0 ? (
              <p className="text-admin-text-tertiary text-xs">No ha visto ningún vídeo todavía.</p>
            ) : (
              <DetailTable head={<><Th>Título</Th><Th>Progreso</Th><Th>Completado</Th><Th>Última vez</Th></>}>
                {detail.watchHistory.map((w) => (
                  <tr key={w.videoId}>
                    <td className="px-3 py-2 text-admin-text whitespace-nowrap">{w.title}</td>
                    <td className="px-3 py-2 text-admin-text-secondary tabular-nums whitespace-nowrap">{fmtProgress(w.progressSec)}</td>
                    <td className="px-3 py-2 whitespace-nowrap">{w.completed ? 'Sí' : 'No'}</td>
                    <td className="px-3 py-2 text-admin-text-tertiary tabular-nums whitespace-nowrap">{fmtDateTime(w.lastWatchedAt)}</td>
                  </tr>
                ))}
              </DetailTable>
            )}
          </div>
        </div>
      ) : null}
    </AdminModal>
  );
}

// ─── Pestañas ─────────────────────────────────────────────────────────────────

// 'with_subscription' = usuarios con cualquier suscripción (excluye admins)
// 'courtesy'          = filtra por source='courtesy', no es un status real (excluye admins)
// 'admin'             = filtra por role='admin' — única pestaña que SÍ los incluye
// ''                  = todos sin filtro (incluye admins y usuarios sin suscripción)
type TabKey = 'active' | 'past_due' | 'cancelled' | 'courtesy' | 'admin' | 'with_subscription' | 'no_plan' | '';

interface Tab {
  key: TabKey;
  label: string;
  countKey: keyof UserStatusCounts | 'with_subscription';
}

const TABS: Tab[] = [
  { key: 'active',            label: 'Activos',         countKey: 'active' },
  { key: 'past_due',          label: 'Vencidos',        countKey: 'past_due' },
  { key: 'cancelled',         label: 'Cancelados',      countKey: 'cancelled' },
  { key: 'courtesy',          label: 'Cortesía',        countKey: 'courtesy' },
  { key: 'admin',             label: 'Administradores', countKey: 'admin' },
  { key: 'with_subscription', label: 'Con suscripción', countKey: 'with_subscription' },
  { key: 'no_plan',           label: 'Sin plan',        countKey: 'no_plan' },
  { key: '',                  label: 'Todos',           countKey: 'total' },
];

const PAGE_SIZE = 25;

// ─── Página ───────────────────────────────────────────────────────────────────

export default function AdminSuscriptoresPage() {
  const { toast } = useToast();
  const searchParams = useSearchParams();
  const [users, setUsers]     = useState<AdminUser[]>([]);
  const [total, setTotal]     = useState(0);
  const [page, setPage]       = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState('');

  // Contadores de pestañas — se cargan una vez y no cambian con la búsqueda
  const [counts, setCounts]         = useState<UserStatusCounts | null>(null);
  const [countsLoading, setCountsLoading] = useState(true);

  // Filtros — tab admite un valor inicial por URL (?tab=active), para poder
  // enlazar aquí ya filtrado desde el dashboard.
  const [tab, setTab] = useState<TabKey>(() => {
    const fromUrl = searchParams.get('tab');
    return (TABS.some((t) => t.key === fromUrl) ? (fromUrl as TabKey) : 'active');
  });
  const [q, setQ]     = useState('');
  const [sort, setSort]   = useState<SortKey>('created_at');
  const [order, setOrder] = useState<SortOrder>('desc');

  const [showCreate, setShowCreate]       = useState(false);
  const [showReminders, setShowReminders] = useState(false);
  const [courtesyUser, setCourtesyUser]   = useState<AdminUser | null>(null);
  const [detailUserId, setDetailUserId]   = useState<string | null>(null);
  const [sendingReminderId, setSendingReminderId] = useState<string | null>(null);

  // Recordatorio manual de "te falta elegir plan" (pestaña "Sin plan").
  // Actualiza la fila en memoria al terminar, para que "Recordatorio
  // enviado" se refleje sin tener que recargar todo el listado.
  const handleSendReminder = async (u: AdminUser) => {
    setSendingReminderId(u.id);
    try {
      const { sentAt } = await apiClient.sendPaymentReminder(u.id);
      setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, reminder_sent_at: sentAt } : x)));
      toast('success', `Recordatorio enviado a "${u.email}"`);
    } catch (e) {
      toast('error', e instanceof ApiError ? e.message : 'No se pudo enviar el recordatorio');
    } finally {
      setSendingReminderId(null);
    }
  };

  // Carga contadores al montar
  useEffect(() => {
    apiClient.getAdminUserStats()
      .then(res => setCounts(res.counts))
      .catch(() => {/* los contadores son UI extra, no bloquean */})
      .finally(() => setCountsLoading(false));
  }, []);

  const load = useCallback(async (p: number, currentTab: TabKey, currentQ: string, currentSort: SortKey, currentOrder: SortOrder) => {
    setLoading(true); setError('');
    try {
      const res = await apiClient.getAdminUsers({
        status:  currentTab || undefined,   // '' → sin parámetro → todos
        q:       currentQ   || undefined,
        limit:   PAGE_SIZE,
        offset:  p * PAGE_SIZE,
        sort:    currentSort,
        order:   currentOrder,
      });
      setUsers(res.users);
      setTotal(res.total);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Error al cargar suscriptores');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { load(page, tab, q, sort, order); }, [load, page, tab, q, sort, order]);

  const refresh = useCallback(() => {
    load(page, tab, q, sort, order);
    apiClient.getAdminUserStats().then(res => setCounts(res.counts)).catch(() => null);
  }, [load, page, tab, q, sort, order]);

  const handleTab = (t: TabKey) => { setTab(t); setPage(0); };
  const handleQ   = (v: string)  => { setQ(v);  setPage(0); };
  const handleSort = (key: SortKey) => {
    if (key === sort) setOrder(o => (o === 'asc' ? 'desc' : 'asc'));
    else { setSort(key); setOrder('desc'); }
    setPage(0);
  };

  return (
    <div className="p-6 space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-display text-[22px] font-bold text-admin-text">Suscriptores</h1>
          <p className="text-admin-text-secondary text-sm mt-0.5">Usuarios registrados y estado de su suscripción</p>
        </div>
        <div className="flex items-center gap-2">
          <Button theme="light" variant="secondary" size="sm" onClick={() => setShowReminders(true)}>
            <i className="ti ti-mail-forward text-[16px]" />
            Recordatorios enviados
          </Button>
          <Button theme="light" variant="primary" size="sm" onClick={() => setShowCreate(true)}>
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
            Crear suscriptor
          </Button>
        </div>
      </div>

      {/* Pestañas de estado */}
      <div className="flex gap-1 flex-wrap border-b border-admin-border pb-0">
        {TABS.map(t => {
          const active = tab === t.key;
          const count = counts ? counts[t.countKey as keyof UserStatusCounts] : null;
          return (
            <button
              key={t.key}
              onClick={() => handleTab(t.key)}
              className={[
                'px-3.5 py-2 text-[13px] font-medium rounded-t-md transition-all border-b-2 -mb-px',
                active
                  ? 'text-admin-text border-brand-bright bg-admin-thead'
                  : 'text-admin-text-secondary border-transparent hover:text-admin-text hover:bg-admin-hover',
              ].join(' ')}
            >
              {t.label}
              {' '}
              <span className={[
                'text-[11px] font-semibold',
                active ? 'text-brand-bright' : 'text-admin-text-tertiary',
              ].join(' ')}>
                {countsLoading ? '…' : count != null ? `(${count.toLocaleString('es-ES')})` : ''}
              </span>
            </button>
          );
        })}
      </div>

      {/* Barra de búsqueda + contador */}
      <div className="flex items-center gap-3 flex-wrap">
        <input
          type="text" value={q} onChange={e => handleQ(e.target.value)}
          placeholder="Buscar por email o nombre…"
          className="bg-white border border-admin-input-border rounded-md px-3 py-2 text-admin-text text-sm
                     placeholder-admin-text-tertiary focus:outline-none focus:border-brand-bright w-64 transition-colors"
        />
        </div>

      {error && (
        <div className="bg-[#fdecea] border border-[#f7cfc9] rounded-md px-4 py-3 text-[#c0392b] text-sm">{error}</div>
      )}

      {/* Tabla */}
      <div className="rounded-admin-card border border-admin-border overflow-hidden bg-admin-surface shadow-admin-card">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-admin-thead border-b border-admin-border">
              <SortableTh label="Usuario" sortKey="email" currentSort={sort} currentOrder={order} onSort={handleSort} />
              <SortableTh label="Plan" sortKey="plan" currentSort={sort} currentOrder={order} onSort={handleSort} className="hidden md:table-cell" />
              <SortableTh label="Estado" sortKey="status" currentSort={sort} currentOrder={order} onSort={handleSort} />
              <SortableTh label="Fin de período" sortKey="period_end" currentSort={sort} currentOrder={order} onSort={handleSort} className="hidden lg:table-cell" />
              <SortableTh label="Creación" sortKey="created_at" currentSort={sort} currentOrder={order} onSort={handleSort} className="hidden xl:table-cell" />
              <th className="px-4 py-3 w-24" />
            </tr>
          </thead>
          <tbody className="divide-y divide-admin-border-soft">
            {loading ? (
              Array.from({ length: 5 }).map((_, i) => (
                <tr key={i} className="animate-pulse">
                  <td className="px-4 py-3"><div className="h-4 w-48 rounded bg-admin-border-soft" /></td>
                  <td className="px-4 py-3 hidden md:table-cell"><div className="h-3 w-16 rounded bg-admin-border-soft" /></td>
                  <td className="px-4 py-3"><div className="h-5 w-14 rounded bg-admin-border-soft" /></td>
                  <td className="px-4 py-3 hidden lg:table-cell"><div className="h-3 w-24 rounded bg-admin-border-soft" /></td>
                  <td className="px-4 py-3 hidden xl:table-cell"><div className="h-3 w-20 rounded bg-admin-border-soft" /></td>
                  <td className="px-4 py-3" />
                </tr>
              ))
            ) : users.length === 0 ? (
              <tr><td colSpan={6} className="px-4 py-10 text-center text-admin-text-tertiary">
                {q ? 'Sin resultados para esta búsqueda.' : 'Sin usuarios en esta categoría.'}
              </td></tr>
            ) : users.map(u => (
              <tr key={u.id} className="hover:bg-admin-hover transition-colors">
                <td className="px-4 py-3">
                  <div>
                    <p className="text-admin-text font-medium text-sm flex items-center gap-1.5">
                      {u.email}
                      {u.stripe_duplicate_count != null && u.stripe_duplicate_count > 1 && (
                        <i
                          className="ti ti-alert-triangle text-[13px] shrink-0"
                          style={{ color: '#c0392b' }}
                          title={`${u.stripe_duplicate_count} clientes distintos en Stripe con este email`}
                        />
                      )}
                    </p>
                    {u.name && <p className="text-admin-text-muted text-xs mt-0.5">{u.name}</p>}
                  </div>
                </td>
                <td className="px-4 py-3 hidden md:table-cell">
                  <span className="text-admin-text-secondary text-xs">
                    {u.plan ? (PLAN_LABELS[u.plan] ?? u.plan) : '—'}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <StatusBadge status={u.status} source={u.source} plan={u.plan} periodEnd={u.period_end} />
                </td>
                <td className="px-4 py-3 hidden lg:table-cell">
                  <span className={[
                    'text-xs tabular-nums',
                    u.period_end && new Date(u.period_end) < new Date() ? 'text-[#c0392b] font-semibold' : 'text-admin-text-secondary',
                  ].join(' ')}>
                    {u.source === 'courtesy' && !u.period_end ? 'Sin caducidad' : fmtDate(u.period_end)}
                  </span>
                </td>
                <td className="px-4 py-3 hidden xl:table-cell">
                  <span className="text-admin-text-muted text-xs tabular-nums">{fmtDate(u.created_at)}</span>
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => setDetailUserId(u.id)}
                      title="Ver detalle del suscriptor"
                      className="p-1.5 rounded text-admin-text-secondary hover:text-admin-text hover:bg-admin-hover transition-colors"
                    >
                      <i className="ti ti-info-circle text-[18px]" />
                    </button>
                    <button
                      onClick={() => setCourtesyUser(u)}
                      title="Otorgar / extender cortesía"
                      className="p-1.5 rounded text-admin-text-secondary hover:text-admin-text hover:bg-admin-hover transition-colors"
                    >
                      <i className="ti ti-gift text-[18px]" />
                    </button>
                    {tab === 'no_plan' && (
                      <button
                        onClick={() => handleSendReminder(u)}
                        disabled={sendingReminderId === u.id}
                        title={u.reminder_sent_at
                          ? `Recordatorio enviado el ${fmtDate(u.reminder_sent_at)} — volver a enviar`
                          : 'Enviar recordatorio de "te falta elegir plan"'}
                        className={[
                          'p-1.5 rounded transition-colors disabled:opacity-50',
                          u.reminder_sent_at
                            ? 'text-[#3e9d6b] hover:bg-admin-hover'
                            : 'text-admin-text-secondary hover:text-admin-text hover:bg-admin-hover',
                        ].join(' ')}
                      >
                        <i className={`ti ${sendingReminderId === u.id ? 'ti-loader-2 animate-spin' : 'ti-mail-forward'} text-[18px]`} />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Pagination
        theme="light"
        total={total} page={page} pageSize={PAGE_SIZE}
        onPageChange={setPage} loading={loading}
      />

      <CreateSubscriberModal
        open={showCreate}
        onClose={() => setShowCreate(false)}
        onCreated={refresh}
      />
      <PaymentRemindersModal
        open={showReminders}
        onClose={() => setShowReminders(false)}
      />
      <CourtesyModal
        user={courtesyUser}
        onClose={() => setCourtesyUser(null)}
        onSaved={refresh}
      />
      <SubscriberDetailModal
        userId={detailUserId}
        onClose={() => setDetailUserId(null)}
        onUpdated={refresh}
      />
    </div>
  );
}
