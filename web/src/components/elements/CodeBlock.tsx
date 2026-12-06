import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'

/** Read-only code with a copy button. Text is rendered as a text node, never as HTML. */
export default function CodeBlock({
  code,
  label,
}: {
  code: string
  label: string
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number>(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="relative min-w-0 overflow-hidden rounded-[20px] border border-line bg-ink">
      <div className="flex items-center justify-between border-b border-line px-4 py-2">
        <span className="label">{label}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="label inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-muted transition-colors hover:text-fg"
        >
          {copied ? (
            <Check size={12} aria-hidden />
          ) : (
            <Copy size={12} aria-hidden />
          )}
          <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="fig overflow-x-auto p-4 text-[13px] leading-6 text-fg/90">
        <code>{code}</code>
      </pre>
    </div>
  )
}
