import { useQuery } from "@tanstack/react-query";

import { getSharedLogin } from "../../lib/api.ts";

/** Names of the active Client Keys; undefined while unknown, as from another machine. */
export function useClientKeyNames(): string[] | undefined {
  const query = useQuery({
    queryKey: ["shared-login"],
    queryFn: () => getSharedLogin(),
    retry: false,
  });
  return query.data?.keys.map(({ name }) => name);
}
