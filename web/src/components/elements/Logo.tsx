import { cnm } from '@/utils/style'

interface LogoProps {
  className?: string
  navTarget?: boolean
  /** Raster width to load; 128 is enough up to ~40px on a 3x screen. */
  px?: 128 | 256
}

/** Fiduciary's brand mark. Decorative: pair it with the wordmark text. Size comes from className. */
export default function Logo({ className, navTarget, px = 128 }: LogoProps) {
  return (
    <img
      src={`/assets/logo-${px}.png`}
      alt=""
      width={px}
      height={px}
      data-nav-seal={navTarget ? '' : undefined}
      draggable={false}
      className={cnm('shrink-0 select-none object-contain', className)}
    />
  )
}
