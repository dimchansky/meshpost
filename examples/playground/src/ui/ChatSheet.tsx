// Collapsible chat: a left-side panel on desktop, a bottom sheet on phones. Everyone or one
// peer privately; text, files (button, drag-and-drop, pasted images) with progress; images
// open in a lightbox. The feed is an aria-live log; your own messages always scroll into view.
import { useSignal } from '@preact/signals'
import { linkify } from '../lib/links'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks'
import type { ChatItem } from '../lib/chatModel'
import { pastedImageName } from '../lib/chatModel'
import { maxChatChars } from '../lib/payloads'
import {
  chatOpen,
  chooseTarget,
  directTarget,
  items,
  previewId,
  sendFile,
  sendText,
  setChatOpen,
  transfers,
  deleteAllMine,
  deleteMessage,
  myMessageCount
} from '../state/chat'
import { displayName } from '../state/people'
import { peers, presenceByPeer } from '../state/room'
import { peerColor } from './CanvasStage'
import { Icon } from './icons'
import { useMenuKeys, type CloseMenu } from './useMenuKeys'

function Lightbox({ file, onClose }: { file: { url: string; name: string }; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) d.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      class="lightbox"
      data-testid="lightbox"
      aria-label={file.name}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) ref.current?.close()
      }}
    >
      <img src={file.url} alt={file.name} class="lightbox-img" />
      <div class="lightbox-bar">
        <span class="lightbox-name">{file.name}</span>
        <a class="chip-btn" href={file.url} download={file.name}>
          <Icon name="download" size={15} /> Download
        </a>
        <button
          type="button"
          class="icon-btn"
          aria-label="Close"
          onClick={() => ref.current?.close()}
        >
          <Icon name="x" size={18} />
        </button>
      </div>
    </dialog>
  )
}

/** Message text with web links made clickable (see lib/links.ts for the safety rules). */
function MessageText({ text }: { text: string }) {
  // Parsed once per message, not on every chat re-render (text is attacker-controlled).
  const parts = useMemo(() => linkify(text), [text])
  return (
    <div class="msg-text">
      {parts.map((part, i) =>
        part.kind === 'text' ? (
          part.text
        ) : (
          <a
            key={i}
            class="msg-link"
            dir="ltr" /* isolates the link: bidi controls around it cannot reorder it */
            href={part.href}
            title={part.href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            referrerpolicy="no-referrer"
            data-testid="msg-link"
          >
            {part.text}
          </a>
        )
      )}
    </div>
  )
}

type MessageItem = ChatItem & { kind: 'message' }

/** Actions on one of my messages: copy its text, delete it for whoever received it. */
function MessageMenu(props: { item: MessageItem; up: boolean; onClose: CloseMenu }) {
  const { item, onClose } = props
  const { ref, onKeyDown } = useMenuKeys(onClose)
  const armed = useSignal(false)
  const who = item.direct && item.to ? displayName(item.to) : null
  return (
    <div
      class={'popover glass menu msg-menu' + (props.up ? ' up' : '')}
      role="menu"
      aria-label="Message actions"
      data-testid="msg-menu"
      tabIndex={-1}
      ref={ref}
      onKeyDown={onKeyDown}
    >
      {item.text !== undefined && navigator.clipboard && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          data-testid="msg-copy"
          onClick={() => {
            void navigator.clipboard.writeText(item.text ?? '').catch(() => {})
            onClose(true)
          }}
        >
          <Icon name="copy" size={18} /> Copy text
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        class={'danger' + (armed.value ? ' confirming' : '')}
        data-testid="msg-delete"
        onClick={() => {
          if (!armed.value) {
            armed.value = true
            return
          }
          deleteMessage(item.id)
          onClose(false) // the message and its button are gone: focus moves to the input
        }}
      >
        <Icon name="trash" size={18} />
        <span aria-live="polite">
          {armed.value
            ? 'Tap again to delete'
            : who
              ? `Delete for you and ${who}`
              : 'Delete for everyone'}
        </span>
      </button>
    </div>
  )
}

/** Chat-wide actions: delete all my messages, as "Clear my drawing" does for ink. */
function ChatMenu({ onClose }: { onClose: CloseMenu }) {
  const { ref, onKeyDown } = useMenuKeys(onClose)
  const armed = useSignal(false)
  const count = myMessageCount.value
  return (
    <div
      class="popover glass menu chat-menu"
      role="menu"
      aria-label="Chat actions"
      data-testid="chat-menu"
      tabIndex={-1}
      ref={ref}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        class={'danger' + (armed.value ? ' confirming' : '')}
        disabled={count === 0}
        data-testid="chat-delete-mine"
        onClick={() => {
          if (!armed.value) {
            armed.value = true
            return
          }
          deleteAllMine()
          onClose(true)
        }}
      >
        <Icon name="trash" size={18} />
        <span class="menu-text">
          <span>
            {armed.value
              ? `Tap again to delete ${count} ${count === 1 ? 'message' : 'messages'}`
              : 'Delete my messages…'}
          </span>
          <span class="menu-hint">For everyone. Files people saved stay with them.</span>
        </span>
      </button>
    </div>
  )
}

const longPressMs = 500

function Message(props: {
  item: ChatItem
  onPreview: (id: number) => void
  menuOpen: boolean
  onMenu: (itemId: number | null) => void
}) {
  const { item, onPreview } = props
  const moreRef = useRef<HTMLButtonElement>(null)
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null)
  const up = useSignal(false)
  useEffect(() => () => clearTimeout(press.current?.timer), [])
  if (item.kind === 'system') {
    return (
      <li class={'msg-system' + (item.error ? ' error' : '')} data-testid="msg-system">
        {item.text}
      </li>
    )
  }
  // Live name while the author is here (renames show up); the name they had otherwise.
  const live = item.mine || presenceByPeer.value.has(item.from)
  const author = live ? displayName(item.from) : item.author
  const actionable = item.mine && item.stamp !== undefined
  const openMenu = (li: Element) => {
    // open upwards near the bottom of the feed, which would clip a menu below the bubble
    const feed = li.closest('.chat-feed')?.getBoundingClientRect()
    up.value = Boolean(feed && li.getBoundingClientRect().bottom > feed.bottom - 130)
    props.onMenu(item.id)
  }
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current.timer)
    press.current = null
  }
  return (
    <li
      class={
        'msg' +
        (item.mine ? ' mine' : '') +
        (item.direct ? ' direct' : '') +
        (props.menuOpen ? ' menu-open' : '')
      }
      data-testid="msg"
      data-direct={item.direct || undefined}
      onContextMenu={(e) => {
        // links and images keep the browser's own menu (copy link, save image)
        if (!actionable || (e.target as Element).closest('a, img')) return
        e.preventDefault()
        openMenu(e.currentTarget)
      }}
      onPointerDown={(e) => {
        // touch: a long press opens the actions (iOS Safari has no contextmenu event)
        if (!actionable || e.pointerType !== 'touch') return
        const li = e.currentTarget
        cancelPress()
        press.current = {
          timer: setTimeout(() => openMenu(li), longPressMs),
          x: e.clientX,
          y: e.clientY
        }
      }}
      onPointerMove={(e) => {
        const p = press.current
        if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancelPress()
      }}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
    >
      {actionable && (
        <div class="msg-actions">
          <button
            type="button"
            class="msg-more"
            aria-label="Message actions"
            aria-haspopup="menu"
            aria-expanded={props.menuOpen}
            data-testid="msg-more"
            ref={moreRef}
            onClick={(e) => {
              const li = e.currentTarget.closest('li')
              if (props.menuOpen) props.onMenu(null)
              else if (li) openMenu(li)
            }}
          >
            <Icon name="more" size={16} />
          </button>
        </div>
      )}
      {props.menuOpen && item.kind === 'message' && (
        <MessageMenu
          item={item}
          up={up.value}
          onClose={(returnFocus) => {
            props.onMenu(null)
            if (returnFocus) moreRef.current?.focus()
          }}
        />
      )}
      <div class="msg-head">
        <span
          class="msg-author"
          style={item.mine ? undefined : { color: peerColor(item.from, 'glass') }}
        >
          {author}
        </span>
        {item.meta && <span class="msg-meta">· {item.meta}</span>}
      </div>
      {item.text !== undefined && <MessageText text={item.text} />}
      {item.file && (
        <div class="msg-file">
          {item.file.preview && (
            <button
              type="button"
              class="msg-img-btn"
              aria-label={`View ${item.file.name} full size`}
              onClick={() => onPreview(item.id)}
            >
              <img
                class="msg-img"
                src={item.file.url}
                alt={item.file.name}
                loading="lazy"
                decoding="async"
              />
            </button>
          )}
          <a
            class="msg-file-link"
            href={item.file.url}
            download={item.file.name}
            data-testid="msg-file"
          >
            <Icon name="download" size={14} /> {item.file.name}
          </a>
        </div>
      )}
    </li>
  )
}

export function ChatSheet() {
  const text = useSignal('')
  const menuFor = useSignal<number | null>(null)
  const chatMenu = useSignal(false)
  const chatMenuBtn = useRef<HTMLButtonElement>(null)
  const dragging = useSignal(false)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const stick = useRef(true)
  const open = chatOpen.value
  const feed = items.value
  const target = directTarget.value
  const ids = peers.value
  const last = feed[feed.length - 1]

  // Keep the newest message in view when the reader is at the bottom or just sent something.
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    if (stick.current || (last?.kind === 'message' && last.mine)) list.scrollTop = list.scrollHeight
  }, [feed, open])

  useEffect(() => {
    if (open && matchMedia('(pointer: fine)').matches) inputRef.current?.focus()
  }, [open])

  // A click anywhere else closes an open message or chat menu.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target instanceof Element ? e.target : null
      if (menuFor.value !== null && !t?.closest('.msg.menu-open')) menuFor.value = null
      if (chatMenu.value && !t?.closest('.chat-more')) chatMenu.value = false
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [])
  // The message whose menu is open was deleted (by its author or evicted): forget it.
  useEffect(() => {
    if (menuFor.peek() !== null && !feed.some((i) => i.id === menuFor.peek())) menuFor.value = null
  }, [feed])

  if (!open) return null
  // The lightbox follows the store: an evicted image (blob URL revoked) closes it.
  const pv = previewId.value
  const pvItem = pv === null ? undefined : feed.find((i) => i.id === pv)
  const previewed = pvItem?.kind === 'message' ? pvItem.file : undefined
  const tr = [...transfers.value.values()]
  const latest = tr[tr.length - 1]

  const submit = () => {
    if (sendText(text.peek())) text.value = ''
  }
  const pickFile = (f: File | null | undefined) => {
    if (f) void sendFile(f)
  }

  return (
    <section
      class={'chat-sheet glass' + (dragging.value ? ' drag-over' : '')}
      aria-label="Chat"
      data-testid="chat-panel"
      onDragOver={(e) => {
        if (!e.dataTransfer?.types.includes('Files')) return
        e.preventDefault()
        dragging.value = true
      }}
      onDragLeave={(e) => {
        if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node))
          dragging.value = false
      }}
      onDrop={(e) => {
        dragging.value = false
        const f = e.dataTransfer?.files?.[0]
        if (!f) return
        e.preventDefault()
        pickFile(f)
      }}
      onPaste={(e) => {
        for (const it of e.clipboardData?.items ?? []) {
          if (it.kind !== 'file' || !it.type.startsWith('image/')) continue
          const raw = it.getAsFile()
          if (!raw) continue
          e.preventDefault()
          pickFile(raw.name ? raw : new File([raw], pastedImageName(it.type), { type: raw.type }))
          return
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && previewId.peek() === null) {
          e.stopPropagation()
          setChatOpen(false)
          document.querySelector<HTMLElement>('[data-testid="chat-toggle"]')?.focus()
        }
      }}
    >
      <header class="chat-head">
        <strong>Chat</strong>
        <label class={'chat-target' + (target ? ' private' : '')}>
          <span>{target ? 'Private to' : 'To'}</span>
          <select
            data-testid="chat-target"
            value={target?.id ?? ''}
            onChange={(e) => {
              chooseTarget(e.currentTarget.value || null)
              inputRef.current?.focus()
            }}
          >
            <option value="">Everyone</option>
            {ids.map((id) => (
              <option key={id} value={id}>
                {displayName(id)}
              </option>
            ))}
            {target?.offline && !ids.includes(target.id) && (
              <option value={target.id}>{target.label} (offline)</option>
            )}
          </select>
        </label>
        <div class="chat-more">
          <button
            type="button"
            class="icon-btn"
            aria-label="Chat actions"
            aria-haspopup="menu"
            aria-expanded={chatMenu.value}
            data-testid="chat-more"
            ref={chatMenuBtn}
            onClick={() => (chatMenu.value = !chatMenu.value)}
          >
            <Icon name="more" size={18} />
          </button>
          {chatMenu.value && (
            <ChatMenu
              onClose={(returnFocus) => {
                chatMenu.value = false
                if (returnFocus) chatMenuBtn.current?.focus()
              }}
            />
          )}
        </div>
        <button
          type="button"
          class="icon-btn"
          aria-label="Hide chat"
          data-testid="chat-close"
          onClick={() => {
            setChatOpen(false)
            document.querySelector<HTMLElement>('[data-testid="chat-toggle"]')?.focus()
          }}
        >
          <Icon name="chevronDown" size={18} />
        </button>
      </header>

      <div
        ref={listRef}
        class="chat-feed"
        role="log"
        tabIndex={0}
        aria-label="Messages"
        data-testid="chat-messages"
        onScroll={(e) => {
          const l = e.currentTarget
          stick.current = l.scrollHeight - l.scrollTop - l.clientHeight < 48
        }}
      >
        <ol class="chat-list">
          {!feed.some((i) => i.kind === 'message') && (
            <li class="chat-empty">No messages yet. Say hi, or drop a file here.</li>
          )}
          {feed.map((it) => (
            <Message
              key={it.id}
              item={it}
              onPreview={(id) => (previewId.value = id)}
              menuOpen={menuFor.value === it.id}
              onMenu={(id) => {
                menuFor.value = id
                if (id === null && !items.peek().some((i) => i.id === it.id))
                  inputRef.current?.focus() // deleted: keep focus in the chat
              }}
            />
          ))}
        </ol>
      </div>

      {target?.offline && (
        <div class="chat-offline" role="status" data-testid="chat-offline">
          {target.label} left.
          <button
            type="button"
            class="chip-btn"
            onClick={() => {
              chooseTarget(null)
              inputRef.current?.focus()
            }}
          >
            Send to everyone
          </button>
        </div>
      )}
      {latest && (
        <div class="chat-transfer" data-testid="transfer">
          <span>
            {latest.label}
            {tr.length > 1 ? ` (+${tr.length - 1} more)` : ''}
          </span>
          <div
            class="chat-progress"
            role="progressbar"
            aria-label="File transfer"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={latest.pct}
          >
            <div style={{ transform: `scaleX(${latest.pct / 100})` }} />
          </div>
        </div>
      )}

      <form
        class="chat-compose"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <button
          type="button"
          class="icon-btn"
          aria-label="Attach a file"
          title="Attach a file (or drop / paste an image)"
          data-testid="chat-attach"
          onClick={() => fileRef.current?.click()}
        >
          <Icon name="paperclip" size={18} />
        </button>
        <input
          ref={fileRef}
          type="file"
          hidden
          data-testid="chat-file-input"
          onChange={(e) => {
            const input = e.currentTarget
            const f = input.files?.[0]
            input.value = ''
            pickFile(f)
          }}
        />
        <textarea
          ref={inputRef}
          rows={1}
          class="chat-input"
          data-testid="chat-input"
          aria-label={target ? `Private message to ${target.label}` : 'Message everyone'}
          placeholder={target ? `Private to ${target.label}` : 'Message'}
          maxLength={maxChatChars}
          value={text.value}
          onInput={(e) => (text.value = e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <button
          type="submit"
          class="icon-btn send"
          aria-label="Send"
          data-testid="chat-send"
          disabled={!text.value.trim()}
        >
          <Icon name="send" size={18} />
        </button>
      </form>
      {previewed && <Lightbox file={previewed} onClose={() => (previewId.value = null)} />}
    </section>
  )
}
