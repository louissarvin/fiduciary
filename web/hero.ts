import { heroui } from '@heroui/theme'

const paper = '#F3EEE3'
const muted = '#AFAAA1'
const ink = '#120F0C'
const raised = '#1C1915'
const stamp = '#E35236'

// Three colors only: ink, paper, stamp. Every HeroUI semantic color maps onto them.
const scale = {
  50: ink,
  100: raised,
  200: '#312D28',
  300: '#46413A',
  400: muted,
  500: muted,
  600: muted,
  700: paper,
  800: paper,
  900: paper,
}

export default heroui({
  defaultTheme: 'dark',
  themes: {
    dark: {
      colors: {
        background: ink,
        foreground: { ...scale, DEFAULT: paper },
        content1: raised,
        content2: raised,
        content3: raised,
        content4: raised,
        divider: '#312D28',
        focus: paper,
        overlay: ink,
        default: { ...scale, DEFAULT: '#312D28', foreground: paper },
        primary: { ...scale, DEFAULT: stamp, foreground: ink },
        secondary: { ...scale, DEFAULT: paper, foreground: ink },
        success: { ...scale, DEFAULT: paper, foreground: ink },
        warning: { ...scale, DEFAULT: paper, foreground: ink },
        danger: { ...scale, DEFAULT: paper, foreground: ink },
      },
    },
  },
})
