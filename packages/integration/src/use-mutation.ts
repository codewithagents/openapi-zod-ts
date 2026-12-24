// fallow-ignore-file unused-file
import { useCallback, useRef } from 'react'
import {
  useMutation as useLibraryMutation,
  type UseMutateAsyncFunction,
  type UseMutateFunction,
  type UseMutationOptions,
  type UseMutationResult,
} from '@tanstack/react-query'

/**
 * The module `use_mutation_import` points generated-hooks-extended/hooks.ts at: a drop-in
 * useMutation that answers a second send with the first one while that is still running.
 */
export function useMutation<TData, TError, TVariables, TContext = unknown>(
  options: UseMutationOptions<TData, TError, TVariables, TContext>
): UseMutationResult<TData, TError, TVariables, TContext> {
  const running = useRef<Promise<TData> | null>(null)
  const mutation = useLibraryMutation(options)
  const { mutateAsync: send } = mutation

  const mutateAsync = useCallback<UseMutateAsyncFunction<TData, TError, TVariables, TContext>>(
    (...args) => {
      if (running.current !== null) return running.current
      const answer = send(...args).finally(() => {
        running.current = null
      })
      running.current = answer
      return answer
    },
    [send]
  )
  const mutate = useCallback<UseMutateFunction<TData, TError, TVariables, TContext>>(
    (...args) => {
      mutateAsync(...args).catch(() => undefined)
    },
    [mutateAsync]
  )

  return { ...mutation, mutate, mutateAsync }
}
