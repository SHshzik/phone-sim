import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createInitialStoryState, restoreStoryState, stepStory, subscribeToSocialProfile, voteSocialPoll, hasLocalFactAt } from "../src/story-execution.ts";
import { getAccessibleSocialPost } from "../src/story-social.ts";
import { createRollbackHistory } from "../src/rollback-history.ts";
import { storyBoundary } from "../src/local-impact.ts";

const intro = "chapters/chapter_01/introduction.json";
const poll = { question: "Куда пойдём?", options: [{ id: "park", text: "Парк", npc_votes: 1 }, { id: "cafe", text: "Кафе", npc_votes: 2 }] };
const condition = { type: "local_poll_selected", app_id: "first", post_id: "one", option_id: "park" };
async function load(edit = () => {}) {
  const files = {
    game: JSON.parse(await readFile(new URL("./fixtures/game-v1/game.json", import.meta.url), "utf8")),
    social: { apps: [{ id: "first", display_name: "Первая" }, { id: "second", display_name: "Вторая" }],
      profiles: [{ id: "author", app_id: "first", handle: "mira", display_name: "Мира", initially_available: true },
        { id: "other", app_id: "second", handle: "friend", display_name: "Друг", initially_available: true }],
      posts: [{ id: "one", profile_id: "author", initially_published: true, media_ids: [], poll: structuredClone(poll) },
        { id: "two", profile_id: "author", initially_published: true, media_ids: [], poll: structuredClone(poll) },
        { id: "later", profile_id: "other", initially_published: false, media_ids: [], text: "Увидимся в парке" }] },
    intro: { id: "introduction", commands: [{ id: "branch", type: "branch", condition: { ...condition }, then_episode_id: "park", else_episode_id: "cafe" }] },
    park: { id: "park", commands: [{ id: "publish", type: "publish_social_post", app_id: "second", post_id: "later" }, { id: "finish", type: "end_story" }] },
    cafe: { id: "cafe", commands: [{ id: "finish", type: "end_story" }] },
  };
  files.game.files.social = "social.json";
  files.game.chapters[0].episodes.push({ id: "park", file: "park.json" }, { id: "cafe", file: "cafe.json" });
  edit(files);
  return loadValidatedGamePackage({ async readText(path) {
    const key = path === intro ? "intro" : path.replace(/\.json$/, "");
    return Object.hasOwn(files, key) ? JSON.stringify(files[key]) : readFile(new URL(`./fixtures/game-v1/${path}`, import.meta.url), "utf8");
  } });
}
test("polls are independently voted, count authored votes + player, branch and publish", async () => {
  const game = await load();
  const fresh = createInitialStoryState(game);
  assert.equal(voteSocialPoll(game, fresh,"first","one","park").status, "rejected");
  let state = subscribeToSocialProfile(game, fresh,"first","author").state;
  const before = state;
  assert.equal(getAccessibleSocialPost(game.social,state.social,"first","one").poll.result, undefined);
  assert.equal(voteSocialPoll(game,state,"second","one","park").status, "rejected");
  assert.equal(voteSocialPoll(game,state,"first","one","unavailable").status, "rejected");
  const history = createRollbackHistory(game,state);
  const ticket=history.capture();
  const result=voteSocialPoll(game,state,"first","one","park");
  assert.equal(result.status,"applied"); state=result.state;
  history.record(ticket,result);
  assert.equal(history.previousChoice().state,before);
  assert.equal(state.cursor,before.cursor);
  assert.equal(state.storyMinutes,before.storyMinutes);
  const projected=getAccessibleSocialPost(game.social,state.social,"first","one").poll.result;
  assert.deepEqual(projected.options.map(o=>o.votes),[2,2]);
  assert.deepEqual(projected.winnerIds,["park","cafe"]);
  assert.equal(voteSocialPoll(game,state,"first","one","cafe").reason,"ALREADY_VOTED");
  state=voteSocialPoll(game,state,"first","two","cafe").state;
  assert.equal(state.social.pollVotes.length,2);
  assert.equal(hasLocalFactAt(game,state,condition,storyBoundary(before)),true);
  assert.equal(hasLocalFactAt(game,state,{ ...condition,type:"local_poll_winner",option_id:"cafe" },storyBoundary(before)),true);
  const restored=restoreStoryState(game,JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored.social.pollVotes,state.social.pollVotes);
  const tampered=JSON.parse(JSON.stringify(state));
  tampered.social.pollVotes[0].boundary.episodeId="cafe";
  assert.equal(restoreStoryState(game,tampered),undefined);
  tampered.social.pollVotes[0].boundary=storyBoundary(before);
  tampered.social.pollVotes.push(tampered.social.pollVotes[0]);
  assert.equal(restoreStoryState(game,tampered),undefined);
  state=stepStory(game,state,state.cursor).state;
  assert.equal(state.cursor.episodeId,"park");
  state=stepStory(game,state,state.cursor).state;
  assert.ok(state.social.publications.some(p=>p.postId==="later"));
  const rewound=history.rewindChoice().state;
  assert.equal(voteSocialPoll(game,rewound,"first","one","cafe").status,"applied");
});
test("late vote does not change executed branch across save restore", async () => {
  const game=await load();
  let state=subscribeToSocialProfile(game,createInitialStoryState(game),"first","author").state;
  const branch=storyBoundary(state);
  state=stepStory(game,state,state.cursor).state;
  assert.equal(state.cursor.episodeId,"cafe");
  state=voteSocialPoll(game,state,"first","one","park").state;
  assert.equal(hasLocalFactAt(game,state,condition,branch),false);
  assert.deepEqual(restoreStoryState(game,JSON.parse(JSON.stringify(state))).social.pollVotes,state.social.pollVotes);
});
test("reject malformed poll counts, duplicate IDs and invalid branches", async () => {
  for (const edit of [
    ({social})=>{social.posts[0].poll.options[0].npc_votes=-1;},
    ({social})=>{social.posts[0].poll.options[0].npc_votes=1.5;},
    ({social})=>{social.posts[0].poll.options[1].id="park";},
    ({social})=>{social.posts[0].poll.options.forEach(o=>o.npc_votes=9007199254740990);},
    ({intro})=>{intro.commands[0].condition.option_id="missing";},
    ({intro})=>{intro.commands[0].condition.app_id="second";},
  ]) await assert.rejects(load(edit));
});

test("playback requires matching social post context and does not advance main branch", async () => {
  const { createPhonePlayback } = await import("../src/phone-playback.ts");
  const game = await load();
  let state = subscribeToSocialProfile(game, createInitialStoryState(game), "first", "author").state;
  const start = state, pending = new Set();
  const playback = createPhonePlayback(game, {
    now: () => 0, readStory: () => state, commitStory: next => { state = next; },
    schedule(_, callback) { pending.add(callback); return () => pending.delete(callback); },
  });
  playback.update({ screen: "social", appId: "first", postId: "one" }, 1, false);
  const token = playback.getView().socialContextToken;
  assert.equal(playback.voteSocialPoll({ appId:"first",postId:"two",optionId:"park",contextToken:token }), false);
  assert.equal(playback.voteSocialPoll({ appId:"first",postId:"one",optionId:"park",contextToken:token }), true);
  assert.equal(state.cursor,start.cursor);
  assert.equal(pending.size,0);
  assert.equal(playback.voteSocialPoll({ appId:"first",postId:"one",optionId:"cafe",contextToken:token }), false);
  playback.update({screen:"home"},1,false);
  assert.equal(playback.voteSocialPoll({appId:"first",postId:"one",optionId:"cafe",contextToken:token}),false);
});

test("social unread flags derive individually from available subscribed posts, views and rollback", async () => {
  const { hasUnreadSocialPosts } = await import("../src/story-social.ts");
  const { confirmSocialPostView } = await import("../src/story-execution.ts");
  const game = await load(({social})=>{
    social.profiles.push({id:"locked",app_id:"second",handle:"locked",display_name:"Закрыто",initially_available:false});
    social.posts.push({id:"secret",profile_id:"locked",media_ids:[],text:"Не доступно",initially_published:true});
  });
  const first=new Set(["first","second"]);
  const dots=state=>[...first].map(app=>hasUnreadSocialPosts(game.social,state.social,app));
  let state=createInitialStoryState(game);
  assert.deepEqual(dots(state),[false,false]);
  state=subscribeToSocialProfile(game,state,"first","author").state;
  state=subscribeToSocialProfile(game,state,"second","other").state;
  assert.deepEqual(dots(state),[true,false]);
  state=confirmSocialPostView(game,state,"first","one").state;
  assert.deepEqual(dots(state),[true,false]);
  const history=createRollbackHistory(game,state);
  const ticket=history.capture();
  const result=confirmSocialPostView(game,state,"first","two");
  history.record(ticket,result); state=result.state;
  assert.deepEqual(dots(state),[false,false]);
  const saved=restoreStoryState(game,JSON.parse(JSON.stringify(state)));
  assert.deepEqual(dots(saved),[false,false]);
  assert.deepEqual(dots(history.rewindStep().state),[true,false]);
  state=voteSocialPoll(game,state,"first","one","park").state;
  state=stepStory(game,state,state.cursor).state;
  state=stepStory(game,state,state.cursor).state;
  assert.deepEqual(dots(state),[false,true]);
  state=confirmSocialPostView(game,state,"second","later").state;
  assert.deepEqual(dots(state),[false,false]);
  assert.deepEqual(dots(createInitialStoryState(game)),[false,false]);
});
