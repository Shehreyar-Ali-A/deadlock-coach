import type { Knowledge } from "./knowledge.js";

const base = "https://api.deadlock-api.com/v1/matches";
const steamBase = 76561197960265728n;
export function accountId(input: string): number | undefined {
  if (!/^\d{1,17}$/.test(input)) return;
  const n = BigInt(input);
  const account = n > steamBase ? n - steamBase : n;
  if (account > 0n && account <= 0xffffffffn) return Number(account);
}

interface Participant { account_id:number; hero_id:number; team:number }
export interface ActiveMatch { match_id:number; game_mode_parsed:string; players:Participant[] }
interface PlayerRow {steam:string;hero:number;gold?:number;upgrades:string[];tick:number}
export interface Snapshot {
  matchId:number; received:number;
  player:{hero:string;inventory:string[];budget?:number};
  enemy:{hero:string;inventory:string[]};
  unknownPlayer:number;unknownEnemy:number;
}

// demofusion uses unquoted entity table identifiers and quoted case-sensitive fields.
// vecUpgrades is held shop inventory. vecAbilityUpgradeState includes leveled abilities.
const select = 'SELECT tick, CAST("m_steamID" AS VARCHAR) AS steam, "m_PlayerDataGlobal__m_nHeroID" AS hero, "m_PlayerDataGlobal__m_iGold" AS gold, "m_PlayerDataGlobal__m_vecUpgrades" AS upgrades FROM CCitadelPlayerController WHERE "m_PlayerDataGlobal__m_nHeroID" > 0';

export function decodeInventory(raw:string[], db:Knowledge) {
  const inventory:string[]=[];
  let unknown=0;
  for(const encoded of raw){
    if(typeof encoded !== "string" || !/^[a-f0-9]{8}(?:00000000)?$/i.test(encoded)){unknown++;continue;}
    const id=Buffer.from(encoded,"hex").readUInt32LE(0);
    const item=db.items.find(a=>a.id===id);
    if(item) inventory.push(item.name); else unknown++;
  }
  return {inventory,unknown};
}

async function* events(response:Response) {
  if(!response.body)throw Error("The spectator stream was empty.");
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let buffer="";
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)return;
      buffer+=decoder.decode(value,{stream:true});
      let boundary:RegExpExecArray|null;
      while((boundary=/\r?\n\r?\n/.exec(buffer))){
        const lines=buffer.slice(0,boundary.index).split(/\r?\n/);
        buffer=buffer.slice(boundary.index+boundary[0].length);
        const event=lines.find(line=>line.startsWith("event:"))?.slice(6).trim()??"message";
        const data=lines.filter(line=>line.startsWith("data:")).map(line=>line.slice(5).trimStart()).join("\n");
        if(event==="error")throw Error("The spectator relay could not produce a snapshot. Try again shortly.");
        if(event==="end")return;
        if(event==="message"&&data)yield JSON.parse(data) as PlayerRow;
      }
      if(buffer.length>1000000)throw Error("Invalid spectator stream.");
    }
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

export class LiveMatches {
  private cache=new Map<string,Snapshot>();
  private pending=new Map<string,Promise<Snapshot>>();
  constructor(private db:Knowledge,private request:typeof fetch=fetch) {}
  async snapshot(account:number,enemyName:string) {
    const name=enemyName.trim().toLowerCase();
    const target=this.db.heroes.find(h=>h.name.toLowerCase()===name);
    if(!target?.id)throw Error("Use the enemy hero’s full in-game name.");
    const key=account+"/"+target.id;
    const now=Date.now();
    for(const [k,s] of this.cache)if(now-s.received>=15000)this.cache.delete(k);
    const cached=this.cache.get(key);
    if(cached)return cached;
    const pending=this.pending.get(key);
    if(pending)return pending;
    const job=this.read(account,target.id).then(s=>{this.cache.set(key,s);return s;}).finally(()=>this.pending.delete(key));
    this.pending.set(key,job);
    return job;
  }
  private async read(account:number,targetId:number):Promise<Snapshot>{
    const signal=AbortSignal.timeout(30000);
    const headers:Record<string,string>={};
    if(process.env.DEADLOCK_API_KEY)headers["X-API-Key"]=process.env.DEADLOCK_API_KEY;
    const get=async(url:URL|string)=>{
      const response=await this.request(url,{headers,signal});
      if(!response.ok) throw Error(response.status===429?"Live match rate limit reached. Try again later.":"Deadlock live API returned HTTP "+response.status+".");
      return response;
    };
    try {
      const matches:ActiveMatch[]=await (await get(base+"/active")).json();
      const match=matches.find(m=>m.game_mode_parsed==="KECitadelGameModeNormal" && m.players.some(p=>p.account_id===account));
      if(!match)throw Error("Your account wasn't in the public normal-match watch list. You can describe both builds with /ask.");
      const own=match.players.find(p=>p.account_id===account)!;
      const enemy=match.players.find(p=>p.hero_id===targetId && p.team!==own.team);
      if(!enemy?.account_id)throw Error("That hero wasn't found on the opposing team in your public match.");
      const hero=this.db.heroes.find(h=>h.id===own.hero_id);
      if(!hero)throw Error("Your hero is missing from the loaded asset version.");
      const ids=[own,enemy].map(p=>String(steamBase+BigInt(p.account_id)));
      const url=new URL(base+"/demo/live/query");
      url.searchParams.set("match_id",String(match.match_id));
      url.searchParams.set("query",select+' AND CAST("m_steamID" AS VARCHAR) IN ('+ids.map(id=>"'"+id+"'").join(",")+")");
      const rows=new Map<string,PlayerRow>();
      for await(const row of events(await get(url))){
        const expected=row.steam===ids[0]?own:row.steam===ids[1]?enemy:undefined;
        if(!expected||expected.hero_id!==row.hero||!Array.isArray(row.upgrades))continue;
        rows.set(row.steam,row);
        if(rows.size===2)break;
      }
      const mine=rows.get(ids[0]),theirs=rows.get(ids[1]);
      if(!mine||!theirs)throw Error("The broadcast ended before both inventories were available.");
      const a=decodeInventory(mine.upgrades,this.db),b=decodeInventory(theirs.upgrades,this.db);
      return {matchId:match.match_id,received:Date.now(),
        player:{hero:hero.name,inventory:a.inventory,budget:Number.isSafeInteger(mine.gold)&&mine.gold!>=0?mine.gold:undefined},
        enemy:{hero:this.db.heroes.find(h=>h.id===targetId)!.name,inventory:b.inventory},
        unknownPlayer:a.unknown,unknownEnemy:b.unknown};
    } catch(e){if(signal.aborted)throw Error("The spectator relay didn't provide both builds within 30 seconds. Try again or use /ask.");throw e;}
  }
}

export function showSnapshot(s:Snapshot){
  const items=(names:string[],unknown:number)=>[...names,...(unknown?[unknown+" unrecognized item ID(s)"]:[])].join(", ")||"No held items in snapshot";
  return "**Spectator snapshot · match "+s.matchId+"** (broadcast may lag)\n"+
    "**You · "+s.player.hero+"** — "+items(s.player.inventory,s.unknownPlayer)+(s.player.budget===undefined?"":" · "+s.player.budget.toLocaleString("en-US")+" souls")+
    "\n**Enemy · "+s.enemy.hero+"** — "+items(s.enemy.inventory,s.unknownEnemy);
}
