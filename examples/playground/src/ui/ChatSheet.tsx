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
  transfers
} from '../state/chat'
import { displayName } from '../state/people'
import { peers, presenceByPeer } from '../state/room'
import { peerColor } from './CanvasStage'
import { Icon } from './icons'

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

function Message({ item, onPreview }: { item: ChatItem; onPreview: (id: number) => void }) {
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
  return (
    <li
      class={'msg' + (item.mine ? ' mine' : '') + (item.direct ? ' direct' : '')}
      data-testid="msg"
      data-direct={item.direct || undefined}
    >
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
            <Message key={it.id} item={it} onPreview={(id) => (previewId.value = id)} />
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
