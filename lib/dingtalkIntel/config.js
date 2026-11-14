/**
 * Public-safe variant of the DingTalk intelligence config. WorkDash does not
 * ship the attention/digest pipeline, but the meeting participant index
 * (lib/meetingPipeline/participantIndex.js) reads `bootstrapDir` to attach
 * optional DingTalk display names to people notes. Point
 * `DINGTALK_BOOTSTRAP_DIR` at a directory containing students.json /
 * identity-links.json; when the directory or files are absent the
 * participant index simply carries no DingTalk-name entries.
 */
export const DINGTALK_INTEL = {
  bootstrapDir:
    process.env.DINGTALK_BOOTSTRAP_DIR ||
    `${process.cwd()}/analysis/dingtalk-bootstrap`,
};

export default DINGTALK_INTEL;
