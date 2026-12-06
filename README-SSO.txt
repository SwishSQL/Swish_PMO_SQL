SWiSH PMO - SWiSH World sign-on (hub v9.30)
Server folder A:\PMO   service SwishPMO   port 8090   https://pmo.swishhh.net
=============================================================================

WHAT THIS RELEASE CHANGES
  SWiSH World can sign people in to SWiSH PMO with one click (a signed link that is valid for 60 seconds).
  No database change, no new package. A person needs an ACTIVE PMO account with the same e-mail as in
  SWiSH World. Test afterwards: SWiSH World -> Settings -> Apps -> SWiSH PMO -> "Test sign-in as me".

HOW IT IS DEPLOYED - nothing to type, nothing to edit by hand
  Normally: DEPLOY-PACKAGE\DEPLOY-ALL.bat -> right-click -> Run as administrator (all apps, then the hub).
  Only this app: DEPLOY-ALL.bat PMO (as administrator) - the same steps for SWiSH PMO alone.
  redeploy-sso.bat in A:\PMO does the same for this one app when the files of this release are already in
  A:\PMO (copied by hand). In that mode source files are not rolled back - only the build and the service.

WHAT THE SCRIPT DOES - SWiSH PMO keeps working until step 6
  1 Checks, changes nothing: the service runs PMO in A:\PMO, A:\PMO\.env exists and PORT is 8090, PMO and
    its database answer (/api/health = 200), the server files are the ones this release replaces.
  2 Backs up the files it replaces, copies the release files and verifies every copy.
  3 Writes the two sign-on lines into A:\PMO\.env (TASK_HUB_SSO_SECRET with the value from SWiSH World's
    settings, TASK_HUB_SOURCE_CODE=PMO): added at the end, under one comment line, when they are not there
    yet. Every other line of the file stays exactly as it is.
  4 Packages: checks they are installed - nothing is downloaded when they are (expected).
  5 Builds the new version (npm run build, 10 seconds to 3 minutes) while PMO keeps running. A page opened
    in the 2 seconds in which the page files are swapped may show "not found" once.
  6 Restarts SwishPMO - the ONLY downtime, expected to be a few seconds: until PMO has connected to its SQL
    Server and answers again. People stay signed in.
  7 Checks the sign-on route on this server and through https://pmo.swishhh.net.
  If a later step fails, the previous version is put back and PMO runs it again if it was running before
  (RESULT: ROLLED BACK). The two sign-on lines stay in A:\PMO\.env; the previous version ignores them.
  DEPLOY-ALL.bat again with nothing new: "already deployed - nothing to do" (no build, no restart).
  redeploy-sso.bat always builds and restarts.

ON HOLD
  SWiSH World signs people in to PMO only after step 7 has verified the sign-on route. Until then, and after
  a failed deploy, the PMO tile opens PMO as a plain link, exactly as before v9.30 (people sign in with their
  PMO e-mail and password). The RESULT table then shows "on hold" and the reason.

BACKUP
  A:\_swish-deploy-backups\PMO\<date-time>\ : files\ = the replaced files, build\dist = the previous build.
  Each deploy first deletes all but the 3 newest of these folders. A:\PMO\.env is not copied there: only the
  two lines are added, and a different older value would stay in the file as a comment.

WHEN SOMETHING FAILS
  Send Claude DEPLOY-ALL-RESULT.txt and DEPLOY-ALL-LOG.txt (next to DEPLOY-ALL.bat); after a run of
  redeploy-sso.bat, the text of its window.
  NOT DEPLOYED: nothing was changed and PMO is left as it was; the RESULT says why in one sentence.
  "does not exist" / "no Windows service runs A:\PMO": the name SwishPMO comes from PMO's own web.config and
  could not be checked before this release. Send the RESULT file; do not rename or change the service.
  DOWN: PMO is not running. It cannot start while its SQL Server does not answer - check that first. The
  RESULT shows the commands to look at and start the service, and the backup folder.
