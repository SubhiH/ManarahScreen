import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

// Reuse each tab's existing status response. Only refresh the local settings
// when Muse or the display changes them, without adding a timer or a website request.
export function useMuseSettingsRefresh(revision?: number) {
  const qc = useQueryClient();
  useEffect(() => {
    if (revision) void qc.invalidateQueries({ queryKey: ['admin-settings'] });
  }, [qc, revision]);
}
