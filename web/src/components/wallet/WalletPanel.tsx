import { Button } from '@heroui/button'
import ChainLink from '@/components/elements/ChainLink'
import { ErrorState } from '@/components/elements/QueryState'
import Frame from '@/components/elements/Frame'
import { useHederaWallet } from '@/hooks/useHederaWallet'
import { hashscan } from '@/utils/hashscan'

/** Not-configured notice, or connect and disconnect for HashPack. Render inside ClientOnly. */
export default function WalletPanel({ title = 'Connect' }: { title?: string }) {
  const w = useHederaWallet()
  if (!w.configured) {
    return (
      <ErrorState
        title="Wallet sign-in is unavailable"
        message="Paying from the browser is off on this site. Agents can still pay with the Agent Kit plugin or the curl request on this page."
      />
    )
  }
  return (
    <Frame className="p-6 sm:p-8">
      <h2 className="label">{title}</h2>
      <p className="mt-4 text-sm text-muted">
        {w.account ? (
          <>
            Connected as{' '}
            <ChainLink href={hashscan.account(w.account)}>
              {w.account}
            </ChainLink>
          </>
        ) : (
          'Use the HashPack extension, or scan the QR code with the HashPack app.'
        )}
      </p>
      <div className="mt-5 flex gap-3">
        {w.account ? (
          <Button
            variant="bordered"
            radius="full"
            className="border-control text-fg"
            isLoading={w.busy}
            onPress={() => void w.disconnect()}
          >
            Disconnect
          </Button>
        ) : (
          <Button
            color="primary"
            radius="full"
            className="font-medium"
            isLoading={w.busy}
            onPress={() => void w.connect()}
          >
            Connect HashPack
          </Button>
        )}
      </div>
      {w.error && (
        <p role="alert" className="mt-4 text-sm text-fg">
          {w.error}
        </p>
      )}
    </Frame>
  )
}
