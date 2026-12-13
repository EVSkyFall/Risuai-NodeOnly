// No imports: chat sync uses these without loading the storage client.

/** A request cut off for getting no answer in time (a save deadline). */
export function isRequestTimeout(error: unknown): boolean {
    return (error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError'
}

/**
 * The request never got an answer: it ran out of time, or fetch failed
 * (fetch rejects with a TypeError when the connection drops or is refused).
 */
export function isNoAnswer(error: unknown): boolean {
    return isRequestTimeout(error) || error instanceof TypeError
}
