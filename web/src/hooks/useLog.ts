'use client';
import { useCallback, useRef, useState } from 'react';

/** Timestamped console shown in the Log panel and exported in traces. */
export function useLog() {
    const [logs, setLogs] = useState<string[]>([]);
    const logsRef = useRef<string[]>([]);

    const log = useCallback((msg: string) => {
        const ts = new Date().toLocaleTimeString('en', { hour12: false, fractionalSecondDigits: 3 });
        logsRef.current = [...logsRef.current, `[${ts}] ${msg}`];
        setLogs(logsRef.current);
        console.log(msg);
    }, []);

    return { logs, logsRef, log };
}
