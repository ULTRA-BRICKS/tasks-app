import { useQuery, type QueryClient } from '@tanstack/react-query';
import { ApiError } from '@/shared/api/client';
const key = (id: string) => ['task-availability', id] as const;
export function markTaskUnavailable(client: QueryClient, id: string) {
  client.setQueryData(key(id), true);
}
export function confirmTaskAvailable(client: QueryClient, ...ids: string[]) {
  for (const id of ids)
    if (client.getQueryData(key(id)) !== undefined) client.setQueryData(key(id), false);
}
export function assertTaskAvailable(client: QueryClient, id: string) {
  if (client.getQueryData(key(id)) === true)
    throw new ApiError(
      404,
      'TASK_UNAVAILABLE',
      'This task could not be confirmed. Your draft is kept; retry its refresh before saving.',
    );
}
/** Availability outlives the mounted editor and is removed with the account's private queries. */
export function useTaskUnavailable(id: string) {
  return useQuery({
    queryKey: key(id),
    queryFn: () => false,
    initialData: false,
    enabled: false,
    gcTime: Infinity,
  }).data;
}
