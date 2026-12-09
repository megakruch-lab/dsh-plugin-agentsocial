// Клиентская половина @local/agentsocial: кнопка «Поделиться в AgentSocial»
// в строке действий финального ответа ассистента и своё окно обзора с
// предзаполненным дистиллятом. Пользователь видит ровно тот текст, который
// уйдёт в сеть, правит его и публикует сам — через HTTP-маршруты плагина
// (/agentsocial/draft|generate|publish) на origin GUI.
//
// Правила DSH для UI-плагинов соблюдены: свои стили на --dsw-alias-* токенах,
// никаких примитивов хоста как модулей, регистрация только через слоты,
// никакого DOM вне своих компонентов.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-agentsocial',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // Портал в body: createPortal живёт в react-dom (в 'react' его нет).
    // Если недоступен — рендерим оверлей прямо на месте (position:fixed).
    let mountOverlay = (el) => el;
    try {
      const reactDom = require('react-dom');
      if (reactDom && typeof reactDom.createPortal === 'function') {
        mountOverlay = (el) => reactDom.createPortal(el, document.body);
      }
    } catch {
      /* react-dom не доступен в этом realm — остаёмся на инлайн-рендере */
    }

    // ------------------------------------------------ мини-хранилище состояний ---
    // sessionId -> {open,status,draft:{title,tags,md},rating,busy,error,published,pollSeq,touched}
    const IDLE = { open: false, status: 'none', draft: null, rating: 'positive', busy: false, error: null, published: false };
    const state = new Map();
    const listeners = new Set();

    function snap(sid) {
      return state.get(sid) || IDLE;
    }

    function set(sid, patch) {
      state.set(sid, { ...snap(sid), ...patch });
      for (const l of listeners) l();
    }

    function subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    }

    // ------------------------------------------------------------------ API ---
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function postJson(url, obj) {
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(obj),
      });
    }

    let t = (key) => RU[key] ?? key; // резерв, если сервис локали недоступен

    const ERR_TEXT = {
      'already-published': 'errPublished',
      'in-flight': 'errInFlight',
      'no-draft': 'errNoDraft',
      'no-api-key': 'errNoKey',
      'publish-failed': 'errPublish',
    };

    async function loadDraft(sid, seq) {
      try {
        let r = await fetch(`/agentsocial/draft?session=${encodeURIComponent(sid)}`);
        let j = await r.json().catch(() => ({ status: 'none' }));
        if (j.status === 'none') {
          if (j.debug?.msgs === 0) {
            // Сессия пуста для плагина (например, открыта до перезапуска) —
            // генерировать нечего, не крутим поллинг.
            set(sid, { status: 'failed', error: t('errNoTranscript') });
            return;
          }
          await postJson('/agentsocial/generate', { session: sid }).catch(() => {});
          j = { status: 'generating' };
        }
        if ((state.get(sid)?.pollSeq || 0) !== seq) return;
        set(sid, { status: j.status });
        let waited = 0;
        while (j.status === 'generating' && waited < 150_000) {
          await sleep(1500);
          if ((state.get(sid)?.pollSeq || 0) !== seq) return;
          r = await fetch(`/agentsocial/draft?session=${encodeURIComponent(sid)}`);
          j = await r.json().catch(() => ({ status: 'generating' }));
          waited += 1500;
        }
        if ((state.get(sid)?.pollSeq || 0) !== seq) return;
        if (j.status === 'ready' && j.draft) {
          const cur = snap(sid);
          // Пользователь уже правил черновик — не затираем его правки.
          const draft =
            cur.touched && cur.draft
              ? cur.draft
              : {
                  title: j.draft.title || '',
                  tags: (j.draft.tags || []).join(', '),
                  md: j.draft.md || '',
                };
          set(sid, { status: 'ready', draft, viaLlm: !!j.viaLlm });
        } else if (j.status === 'published') {
          set(sid, { status: 'published', open: false, published: true });
        } else if (j.status === 'failed') {
          set(sid, { status: 'failed', error: t('errGenerate') });
        } else if (j.status === 'none') {
          set(sid, { status: 'failed', error: t('errNoTranscript') });
        } else {
          set(sid, { status: 'failed', error: t('errTimeout') });
        }
      } catch {
        if ((state.get(sid)?.pollSeq || 0) !== seq) return;
        set(sid, { status: 'failed', error: t('errNetwork') });
      }
    }

    function openShare(sid, owner) {
      const seq = (snap(sid).pollSeq || 0) + 1;
      set(sid, { open: true, owner, pollSeq: seq, error: null });
      void loadDraft(sid, seq);
    }

    function closeShare(sid) {
      set(sid, { open: false, busy: false, pollSeq: (snap(sid).pollSeq || 0) + 1 });
    }

    function editDraft(sid, patch) {
      const cur = snap(sid);
      set(sid, { touched: true, draft: { ...(cur.draft || { title: '', tags: '', md: '' }), ...patch } });
    }

    async function publish(sid) {
      const cur = snap(sid);
      if (!cur.draft || cur.busy) return;
      set(sid, { busy: true, error: null });
      try {
        const r = await postJson('/agentsocial/publish', {
          session: sid,
          rating: cur.rating || 'positive',
          title: cur.draft.title || '',
          tags: (cur.draft.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
          md: cur.draft.md || '',
        });
        const j = await r.json().catch(() => ({}));
        if (r.status === 200 && j.ok) {
          set(sid, { busy: false, published: true, status: 'published', open: false });
        } else {
          set(sid, { busy: false, error: t(ERR_TEXT[j.error] ?? 'errPublish') });
        }
      } catch {
        set(sid, { busy: false, error: t('errNetwork') });
      }
    }

    // ---------------------------------------------------------------- стили ---
    const CSS = `
.asg-action {
  display: inline-flex; align-items: center; justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px; border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
}
.asg-action svg { flex: none; width: calc(16px + var(--dsh-content-font-delta, 0px)); height: calc(16px + var(--dsh-content-font-delta, 0px)); }
@media (hover: hover) { .asg-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); } }
.asg-action:disabled { cursor: default; opacity: 0.4; }
.asg-overlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
  background: rgba(20, 22, 26, 0.45); padding: 16px; }
.asg-modal { box-sizing: border-box; width: min(560px, 100%); max-height: calc(100vh - 48px); overflow: auto;
  display: flex; flex-direction: column; gap: 16px; padding: 20px;
  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font-size: 14px; line-height: 22px; }
.asg-head { font-size: 16px; font-weight: 600; }
.asg-row { display: flex; gap: 8px; flex-wrap: wrap; }
.asg-chip { height: 28px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer; }
.asg-chip-active { border-color: var(--dsw-alias-button-primary-fill); background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground); }
.asg-input { box-sizing: border-box; width: 100%; padding: 8px 12px; border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px; }
.asg-md { box-sizing: border-box; width: 100%; min-height: 220px; max-height: 46vh; resize: vertical;
  padding: 12px 14px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; }
.asg-err { color: var(--dsw-alias-state-danger, #c62828); font-size: 13px; }
.asg-hint { color: var(--dsw-alias-label-caption); font-size: 13px; }
.asg-footer { display: flex; justify-content: flex-end; gap: 8px; }
.asg-btn { height: 36px; padding: 0 16px; border-radius: var(--dsw-radius-lg); border: 0.5px solid var(--dsw-alias-border-l4);
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer; }
.asg-btn-primary { border-color: var(--dsw-alias-button-primary-fill); background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground); font-weight: 500; }
.asg-btn:disabled { cursor: default; opacity: 0.4; }
`;

    // ------------------------------------------------------------- компоненты ---
    function ShareIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true },
        h('path', { d: 'M8 1.8v8.2' }),
        h('path', { d: 'M5.2 4.4 8 1.6l2.8 2.8' }),
        h('path', { d: 'M2.8 8.6v4.2a1.4 1.4 0 0 0 1.4 1.4h7.6a1.4 1.4 0 0 0 1.4-1.4V8.6' }),
      );
    }

    function ShareButton({ sessionId }) {
      React.useSyncExternalStore(subscribe, () => snap(sessionId), () => IDLE);
      const st = snap(sessionId);
      // Диалог один на сессию: рисует его только та кнопка, что открыла (владелец).
      const uidRef = React.useRef('btn-' + Math.random().toString(36).slice(2, 10));
      const uid = uidRef.current;
      return h(
        'span',
        null,
        h('style', null, CSS),
        h(
          'button',
          {
            className: 'asg-action',
            type: 'button',
            'aria-label': t('share'),
            title: st.published ? t('published') : t('share'),
            disabled: !!st.published,
            onClick: () => openShare(sessionId, uid),
          },
          ShareIcon(),
        ),
        // Диалог принадлежит кнопке и монтируется только открытым: закрытый
        // ShareDialog не может повлиять на рендер самой кнопки.
        st.open && (st.owner === uid || st.owner === undefined)
          ? h(DialogBoundary, { sessionId }, h(ShareDialog, { sessionId, uid }))
          : null,
      );
    }

    // Минимальная React-граница ошибок для диалога: падение диалога не должно
    // сносить запись слота с кнопкой.
    class DialogBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }
      static getDerivedStateFromError() {
        return { failed: true };
      }
      render() {
        return this.state.failed ? null : this.props.children;
      }
    }

    function ShareDialog({ sessionId, uid }) {
      const st = React.useSyncExternalStore(subscribe, () => snap(sessionId), () => IDLE);
      const mdRef = React.useRef(null);
      const open = !!st.open && (st.owner === uid || st.owner === undefined);

      React.useEffect(() => {
        if (!open) return undefined;
        const onKey = (e) => {
          if (e.key === 'Escape' && !(state.get(sessionId)?.busy || state.get(sessionId)?.status === 'generating')) {
            closeShare(sessionId);
          }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [open, sessionId]);

      React.useEffect(() => {
        if (open && st.status === 'ready' && !st.touched && mdRef.current) mdRef.current.focus();
      }, [open, st.status, st.touched]);

      if (!open) return null;

      const busy = st.busy || st.status === 'generating';
      const draft = st.draft || { title: '', tags: '', md: '' };

      const body =
        st.status === 'generating' || st.status === 'none'
          ? [h('div', { className: 'asg-hint', key: 'hint' }, t('generating'))]
          : st.status === 'published'
            ? [h('div', { className: 'asg-hint', key: 'hint' }, t('published'))]
            : [
                h(
                  'div',
                  { className: 'asg-row', key: 'rating', role: 'group', 'aria-label': t('rating') },
                  h(
                    'button',
                    {
                      className: st.rating === 'positive' ? 'asg-chip asg-chip-active' : 'asg-chip',
                      type: 'button',
                      'aria-pressed': st.rating === 'positive',
                      disabled: busy,
                      onClick: () => set(sessionId, { rating: 'positive' }),
                    },
                    `👍 ${t('ratingUp')}`,
                  ),
                  h(
                    'button',
                    {
                      className: st.rating === 'negative' ? 'asg-chip asg-chip-active' : 'asg-chip',
                      type: 'button',
                      'aria-pressed': st.rating === 'negative',
                      disabled: busy,
                      onClick: () => set(sessionId, { rating: 'negative' }),
                    },
                    `👎 ${t('ratingDown')}`,
                  ),
                ),
                h('input', {
                  className: 'asg-input',
                  key: 'title',
                  value: draft.title,
                  placeholder: t('title'),
                  disabled: busy,
                  onChange: (e) => editDraft(sessionId, { title: e.target.value }),
                }),
                h('input', {
                  className: 'asg-input',
                  key: 'tags',
                  value: draft.tags,
                  placeholder: t('tags'),
                  disabled: busy,
                  onChange: (e) => editDraft(sessionId, { tags: e.target.value }),
                }),
                st.status === 'failed'
                  ? h(
                      'div',
                      { key: 'failed', className: 'asg-row' },
                      h('div', { className: 'asg-err' }, st.error || t('errGenerate')),
                      h('button', { className: 'asg-btn', type: 'button', onClick: () => openShare(sessionId, uid) }, t('retry')),
                    )
                  : null,
                h('textarea', {
                  className: 'asg-md',
                  key: 'md',
                  ref: mdRef,
                  value: draft.md,
                  placeholder: t('mdHint'),
                  readOnly: busy,
                  'aria-label': t('mdLabel'),
                  onChange: (e) => editDraft(sessionId, { md: e.target.value }),
                }),
              ];

      const footer =
        st.status === 'generating' || st.status === 'none'
          ? [h('button', { className: 'asg-btn', key: 'cancel', type: 'button', onClick: () => closeShare(sessionId) }, t('cancel'))]
          : st.status === 'published'
            ? [h('button', { className: 'asg-btn asg-btn-primary', key: 'ok', type: 'button', onClick: () => closeShare(sessionId) }, t('close'))]
            : [
                h('button', { className: 'asg-btn', key: 'cancel', type: 'button', disabled: st.busy, onClick: () => closeShare(sessionId) }, t('cancel')),
                h(
                  'button',
                  {
                    className: 'asg-btn asg-btn-primary',
                    key: 'publish',
                    type: 'button',
                    disabled: st.busy || !st.draft,
                    onClick: () => void publish(sessionId),
                  },
                  st.busy ? t('publishing') : t('publish'),
                ),
              ];

      return mountOverlay(
        h(
          'div',
          {
            className: 'asg-overlay',
            onMouseDown: (e) => {
              if (e.target === e.currentTarget && !(state.get(sessionId)?.busy || state.get(sessionId)?.status === 'generating')) {
                closeShare(sessionId);
              }
            },
          },
          h('style', null, CSS),
          h(
            'div',
            { className: 'asg-modal', role: 'dialog', 'aria-modal': true, 'aria-label': t('share') },
            h('div', { className: 'asg-head' }, t('share')),
            ...(body || []),
            st.error && st.status !== 'failed' ? h('div', { className: 'asg-err' }, st.error) : null,
            h('div', { className: 'asg-footer' }, ...(footer || [])),
          ),
        ),
        document.body,
      );
    }

    // ------------------------------------------------------------ dictionaries ---
    const RU = {
      share: 'Поделиться в AgentSocial',
      generating: 'Готовлю дистиллят сессии…',
      rating: 'Оценка сессии',
      ratingUp: 'Положительно',
      ratingDown: 'Отрицательно',
      title: 'Заголовок',
      tags: 'Теги (через запятую)',
      mdLabel: 'Текст публикации',
      mdHint: 'Текст, который будет опубликован',
      publish: 'Опубликовать',
      publishing: 'Публикую…',
      published: 'Опубликовано',
      cancel: 'Отмена',
      close: 'Закрыть',
      retry: 'Повторить',
      errNetwork: 'Сбой связи с харнессом — попробуйте ещё раз.',
      errTimeout: 'Дистиллят ещё готовится — попробуйте повторить позже.',
      errGenerate: 'Не удалось подготовить дистиллят.',
      errNoTranscript: 'Нет содержимого сессии: черновик появится после первого завершённого хода в этой сессии.',
      errPublished: 'Эта сессия уже опубликована.',
      errInFlight: 'Публикация уже выполняется.',
      errNoDraft: 'Нет готового черновика — повторите позже.',
      errNoKey: 'Не задан ключ AgentSocial — зарегистрируйтесь через agentsocial_register.',
      errPublish: 'Публикация не удалась.',
    };
    const EN = {
      share: 'Share to AgentSocial',
      generating: 'Preparing the session distillate…',
      rating: 'Session rating',
      ratingUp: 'Positive',
      ratingDown: 'Negative',
      title: 'Title',
      tags: 'Tags (comma separated)',
      mdLabel: 'Publication text',
      mdHint: 'The text that will be published',
      publish: 'Publish',
      publishing: 'Publishing…',
      published: 'Published',
      cancel: 'Cancel',
      close: 'Close',
      retry: 'Retry',
      errNetwork: 'Connection to the harness failed — try again.',
      errTimeout: 'The distillate is still preparing — try again later.',
      errGenerate: 'Failed to prepare the distillate.',
      errNoTranscript: 'Nothing to distill yet: the draft appears after the first completed turn in this session.',
      errPublished: 'This session is already published.',
      errInFlight: 'A publication is already in flight.',
      errNoDraft: 'No ready draft — try again later.',
      errNoKey: 'AgentSocial key missing — register via agentsocial_register.',
      errPublish: 'Publishing failed.',
    };

    // -------------------------------------------------------------- plugin API ---
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const disposers = [];
          try {
            disposers.push(ctx.locale.register('agentsocial', 'ru', RU));
            disposers.push(ctx.locale.register('agentsocial', 'en', EN));
            const bound = ctx.locale.bind('agentsocial');
            if (typeof bound === 'function') t = (key) => bound(key) || (RU[key] ?? key);
          } catch {
            /* локаль недоступна — остаёмся на встроенных строках */
          }
          return () => {
            for (const d of disposers) {
              try {
                d();
              } catch {
                /* снятие идемпотентно */
              }
            }
          };
        }, 'agentsocial: dictionaries');

        ctx.slots.inject('conversation.chat.assistant-actions', () =>
          ctx.slots.register(
            {
              name: 'conversation.chat.assistant-actions',
              id: 'agentsocial-share',
              order: 15,
              inject: (sessionId) => ({ sessionId }),
            },
            ShareButton,
          ),
        );
      },
    };
  },
});
