import { cnm } from '@/utils/style'

interface FrameProps extends React.HTMLAttributes<HTMLElement> {
  as?: 'div' | 'section' | 'article'
}

/** Hairline box, 24px radius. */
export default function Frame({
  as: Tag = 'div',
  className,
  children,
  ...rest
}: FrameProps) {
  return (
    <Tag
      className={cnm(
        'relative min-w-0 rounded-[32px] border border-line bg-raised/40',
        className,
      )}
      {...rest}
    >
      {children}
    </Tag>
  )
}
