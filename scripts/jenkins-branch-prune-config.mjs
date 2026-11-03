// Canonical job configuration; rendered to stdout and published through SVN + Jenkins APIs (docs/33).
const ref = process.argv[2] ?? "main";
if (ref !== "main" && !/^[a-f0-9]{40}$/.test(ref)) {
  throw new Error("Script ref must be main or an exact reviewed commit SHA");
}

const shell = `#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$PRUNE_SCRIPT_REF" == main || "$PRUNE_SCRIPT_REF" =~ ^[a-f0-9]{40}$ ]] || { echo INVALID_REF; exit 1; }
timeout --signal=TERM --kill-after=10s 10m ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 rmi "bash -s -- $PRUNE_SCRIPT_REF" <<'RMI_PRUNE'
set -Eeuo pipefail
[[ "$(hostname)" == rmi ]] || { echo RMI_ONLY; exit 1; }
export PATH=/home/tobi/skripte/ai-tutor-lab-jenkins/toolchain/node_modules/.bin:/usr/local/bin:/usr/bin:/bin
umask 077
state_dir=/home/tobi/skripte/ai-tutor-lab-jenkins/state
script_sha=$(gh api "repos/dimto13/ai-tutor-lab/commits/$1" --jq .sha </dev/null)
echo "Prune host: $(hostname); user: $(id -un); script SHA: $script_sha"
script=$(mktemp --suffix=.mjs)
trap 'rm -f "$script"' EXIT
# bash liest dieses Skript von stdin; kein Befehl darf den Rest davon mitlesen.
gh api --method GET repos/dimto13/ai-tutor-lab/contents/scripts/prune-local-branches.mjs -f "ref=$script_sha" --jq .content </dev/null | base64 --decode > "$script"
timeout --signal=TERM --kill-after=10s 8m node "$script" --apply --repo /home/tobi/skripte/ai-tutor-lab --state "$state_dir" </dev/null
RMI_PRUNE
`;

function xml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

console.log(`<?xml version="1.0" encoding="UTF-8"?>
<project>
  <actions/>
  <description>Deletes local branches of merged and closed pull requests in the RMI checkout /home/tobi/skripte/ai-tutor-lab. Only branches fully contained in their pull request head; never main, deploy or checked-out branches. Source: dimto13/ai-tutor-lab scripts/jenkins-branch-prune-config.mjs, docs/33.</description>
  <keepDependencies>false</keepDependencies>
  <properties>
    <jenkins.model.BuildDiscarderProperty>
      <strategy class="hudson.tasks.LogRotator">
        <daysToKeep>14</daysToKeep><numToKeep>100</numToKeep>
        <artifactDaysToKeep>-1</artifactDaysToKeep><artifactNumToKeep>-1</artifactNumToKeep>
      </strategy>
    </jenkins.model.BuildDiscarderProperty>
    <hudson.model.ParametersDefinitionProperty>
      <parameterDefinitions>
        <hudson.model.StringParameterDefinition>
          <name>PRUNE_SCRIPT_REF</name>
          <description>main normally; exact tested feature SHA only during initial scheduler validation.</description>
          <defaultValue>${ref}</defaultValue><trim>true</trim>
        </hudson.model.StringParameterDefinition>
      </parameterDefinitions>
    </hudson.model.ParametersDefinitionProperty>
  </properties>
  <scm class="hudson.scm.NullSCM"/>
  <canRoam>true</canRoam><disabled>false</disabled>
  <blockBuildWhenDownstreamBuilding>false</blockBuildWhenDownstreamBuilding>
  <blockBuildWhenUpstreamBuilding>false</blockBuildWhenUpstreamBuilding>
  <triggers><hudson.triggers.TimerTrigger><spec>H * * * *</spec></hudson.triggers.TimerTrigger></triggers>
  <concurrentBuild>false</concurrentBuild>
  <builders><hudson.tasks.Shell><command>${xml(shell)}</command></hudson.tasks.Shell></builders>
  <publishers/><buildWrappers/>
</project>`);
