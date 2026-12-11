import { feedRefreshInterval } from '@/shared/lib/feed-refresh';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Issue,
  IssueDetail,
  IssueFilters,
  Page,
  PreCanonicalCodeHistory,
  SourceTaskReference,
} from '@tickets/contracts';
import { api, ApiError } from '@/shared/api/client';
import { markTaskUnavailable, confirmTaskAvailable } from '@/shared/lib/task-availability';
import type { sourceTaskReference } from '@/shared/lib/task-reference';
export function useIssues(
  filters: IssueFilters,
  options: { live?: boolean; enabled?: boolean } = {},
) {
  return useInfiniteQuery<Page<Issue>>({
    queryKey: ['issues', filters],
    enabled: options.enabled ?? true,
    refetchInterval: options.live
      ? (query) => feedRefreshInterval(query.state.data?.pages.length ?? 1)
      : false,
    refetchIntervalInBackground: false,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams(
        Object.entries({ ...filters, limit: 100, cursor: pageParam })
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => [k, String(v)]),
      );
      return api<Page<Issue>>('/v1/issues?' + query, { signal });
    },
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
}
export function useIssue(id: string | undefined) {
  const client = useQueryClient();
  return useQuery({
    queryKey: ['issue', id],
    queryFn: async ({ signal }) => {
      try {
        const issue = await api<IssueDetail>('/v1/issues/' + encodeURIComponent(id!), { signal });
        confirmTaskAvailable(client, id!, issue.id);
        return issue;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          const previous = client.getQueryData<IssueDetail>(['issue', id]);
          markTaskUnavailable(client, previous?.id ?? id!);
        }
        throw error;
      }
    },
    enabled: Boolean(id),
  });
}
/** Explicit historical lookup; bare codes keep resolving through useIssue to their current holder. */
export const usePreCanonicalCode = (code: string | null) =>
  useQuery({
    queryKey: ['pre-canonical-code', code],
    queryFn: ({ signal }) =>
      api<PreCanonicalCodeHistory>('/v1/issues/pre-canonical/' + encodeURIComponent(code!), {
        signal,
      }),
    enabled: Boolean(code),
  });

/** Re-resolve each source-link visit; cached mappings or errors are not fresh observations. */
export const useSourceTaskReference = (
  reference: ReturnType<typeof sourceTaskReference>,
  workspaceId: string | undefined,
) =>
  useQuery({
    queryKey: [
      'source-task-reference',
      workspaceId,
      reference?.organizationId,
      reference?.sourceId,
    ],
    queryFn: ({ signal }) =>
      api<SourceTaskReference>(
        '/v1/task-references/linear/' +
          encodeURIComponent(reference!.organizationId) +
          '/' +
          encodeURIComponent(reference!.sourceId),
        { signal },
      ),
    enabled: Boolean(reference && workspaceId),
    refetchOnMount: 'always',
  });
export const priorities = [
  { value: '0', label: 'No priority' },
  { value: '1', label: 'Urgent' },
  { value: '2', label: 'High' },
  { value: '3', label: 'Medium' },
  { value: '4', label: 'Low' },
];
