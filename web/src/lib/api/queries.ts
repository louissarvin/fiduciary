import { queryOptions } from '@tanstack/react-query'
import { ApiError, apiGet, apiGetRaw } from './client'
import {
  AgentApi,
  AgentDescriptor,
  AgentRegistration,
  Auction,
  Books,
  CaseDetail,
  CaseList,
  Enrollment,
  Opinion,
  Readiness,
  Ucp,
  Waterfall,
} from './schemas'
import type { Price } from './client'
import { exchangeRate } from '@/lib/mirror/client'
import { lockFromCatalog, selectHandler } from '@/lib/x402/offer'

const seg = encodeURIComponent

export const booksQuery = queryOptions({
  queryKey: ['books'],
  queryFn: ({ signal }) => apiGet('/books', Books, signal),
  refetchInterval: 30_000,
})

export const readinessQuery = queryOptions({
  queryKey: ['ready'],
  queryFn: ({ signal }) => apiGet('/health/ready', Readiness, signal),
  refetchInterval: 60_000,
  retry: false,
})

export const opinionQuery = (account: string) =>
  queryOptions({
    queryKey: ['opinion', account],
    queryFn: ({ signal }) =>
      apiGet(`/opinion/${seg(account)}`, Opinion, signal),
    retry: (n, e) =>
      n < 1 && !(e instanceof Error && 'status' in e && e.status === 404),
  })

export const auditQuery = (id: string) =>
  queryOptions({
    queryKey: ['audit', id],
    queryFn: ({ signal }) => apiGet(`/audit/${seg(id)}`, Opinion, signal),
  })

const AUDIT_DONE = new Set(['done', 'untied', 'failed'])

export const auditLiveQuery = (id: string) =>
  queryOptions({
    ...auditQuery(id),
    refetchInterval: (q) =>
      q.state.data && AUDIT_DONE.has(q.state.data.status) ? false : 4_000,
    retry: (n) => n < 30,
    retryDelay: 3_000,
  })

export const casesQuery = queryOptions({
  queryKey: ['cases'],
  queryFn: ({ signal }) => apiGet('/chapter/cases', CaseList, signal),
  refetchInterval: 20_000,
})

export const caseQuery = (id: string) =>
  queryOptions({
    queryKey: ['case', id],
    queryFn: ({ signal }) =>
      apiGet(`/chapter/cases/${seg(id)}`, CaseDetail, signal),
    refetchInterval: (q) =>
      q.state.data?.status === 'CLOSED' ? false : 10_000,
  })

export const auctionQuery = (id: string) =>
  queryOptions({
    queryKey: ['auction', id],
    queryFn: ({ signal }) =>
      apiGet(`/chapter/cases/${seg(id)}/auction`, Auction, signal),
    retry: false,
    refetchInterval: (q) =>
      q.state.status === 'error' || q.state.data?.phase === 'SETTLED'
        ? false
        : 10_000,
  })

export const priceQuery = (path: string) =>
  queryOptions({
    queryKey: ['price', path],
    // From the public catalog and the mirror rate: an unpaid probe would log a 402 on every page load.
    queryFn: async ({ signal }): Promise<Price> => {
      const [ucp, rate] = await Promise.all([
        apiGetRaw('/.well-known/ucp', Ucp, signal),
        exchangeRate(signal).catch(() => undefined),
      ])
      const resources = selectHandler(ucp).config.resources
      if (!rate)
        throw new ApiError('Price is not available right now.', 'NO_PRICE', 0)
      const lock = lockFromCatalog(resources, path, [rate.current_rate], 0)
      return {
        usdc: lock.maxUsdcAtomic.toString(),
        hbarTinybar: lock.maxTinybar.toString(),
      }
    },
    staleTime: 5 * 60_000,
    retry: false,
  })

export const waterfallQuery = (id: string) =>
  queryOptions({
    queryKey: ['waterfall', id],
    queryFn: ({ signal }) =>
      apiGet(`/chapter/cases/${seg(id)}/waterfall`, Waterfall, signal),
    retry: false,
  })

export const enrollmentQuery = (account: string, poll = false) =>
  queryOptions({
    queryKey: ['enrollment', account],
    queryFn: ({ signal }) =>
      apiGet(`/chapter/enrollments/${seg(account)}`, Enrollment, signal),
    retry: false,
    refetchInterval: poll ? 5_000 : false,
  })

export const agentDescriptorQuery = queryOptions({
  queryKey: ['agent.json'],
  queryFn: ({ signal }) =>
    apiGetRaw('/.well-known/agent.json', AgentDescriptor, signal),
  staleTime: 10 * 60_000,
})

export const registrationQuery = queryOptions({
  queryKey: ['agent-registration.json'],
  queryFn: ({ signal }) =>
    apiGetRaw(
      '/.well-known/agent-registration.json',
      AgentRegistration,
      signal,
    ),
  staleTime: 10 * 60_000,
})

export const ucpQuery = queryOptions({
  queryKey: ['ucp'],
  queryFn: ({ signal }) => apiGetRaw('/.well-known/ucp', Ucp, signal),
  staleTime: 5 * 60_000,
})

export const agentQuery = (agentId: string) =>
  queryOptions({
    queryKey: ['agent', agentId],
    queryFn: ({ signal }) =>
      apiGet(`/agents/${seg(agentId)}`, AgentApi, signal),
    staleTime: 60_000,
    retry: (n, e) => n < 1 && !(e instanceof ApiError && e.status === 404),
  })
