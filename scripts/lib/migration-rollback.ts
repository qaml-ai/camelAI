export function assertRollbackSelection(script: string, selectedScript: string | undefined, protectedApp: boolean,
  optIn = process.env.COMPLETE_ENTERPRISE_SCRIPT): void {
  if (selectedScript !== undefined && selectedScript !== script) {
    throw new Error('--script and --rollback must name the same exact app');
  }
  if ((optIn !== undefined && (optIn !== script || selectedScript !== script)) ||
      (protectedApp && (optIn !== script || selectedScript !== script))) {
    throw new Error('Enterprise rollback requires matching COMPLETE_ENTERPRISE_SCRIPT, --script and --rollback');
  }
}
