// One outcome vector per viewer. Unrated titles have unknown relevance. The
// metric measures retrieval of known future positives, not absolute quality.
import assert from 'node:assert/strict';

const discounts=Array.from({length:10},(_,i)=>1/Math.log2(i+2));
const sum=a=>a.reduce((x,y)=>x+y,0);
export function assess({positive,lower,votes},page){
  const liked=new Set(positive),other=new Set(lower),history=new Set(votes.map(v=>v.id));
  assert.equal(new Set([...positive,...lower,...history]).size,positive.length+lower.length+votes.length);
  assert(page.length>=10);
  const rejected=new Set(votes.filter(v=>v.weight<0).map(v=>v.id));
  const top=page.slice(0,10),distinct=new Set(top);
  const hits=top.map((id,i)=>Number(liked.has(id)&&top.indexOf(id)===i));
  const missed=top.map((id,i)=>Number(other.has(id)&&top.indexOf(id)===i));
  const result={
    distinct10:distinct.size,
    inHistory10:top.filter(id=>history.has(id)).length,
    rejected10:top.filter(id=>rejected.has(id)).length,
    positive10:sum(hits),
    lower10:sum(missed),
    knownSlots10:sum(hits)+sum(missed)
  };
  if(liked.size){
    result.hit10=Number(hits.some(Boolean));
    result.firstLike10=Number(distinct.has(positive[0]));
    result.recall10=sum(hits)/liked.size;
    // Grant gain once per film at its real first slot, leaving gaps intact.
    result.ndcg10=sum(hits.map((h,i)=>h*discounts[i]))/sum(discounts.slice(0,liked.size));
  }
  if(other.size){
    result.anyLower10=Number(missed.some(Boolean));
    result.firstLower10=Number(distinct.has(lower[0]));
  }
  return result;
}

const round=x=>Math.round(x*1e7)/1e7;
function stats(values){
  const n=values.length,mean=sum(values)/n;
  return {n,mean:round(mean)};
}
function compare(values){
  const n=values.length,mean=sum(values)/n;
  const error=1.96*Math.sqrt(sum(values.map(x=>(x-mean)**2))/Math.max(1,n-1)/n);
  return {...stats(values),better:values.filter(x=>x>0).length,worse:values.filter(x=>x<0).length,
    ...(n>1?{ci:[round(mean-error),round(mean+error)]}:{})};
}
export function summarize(rows,reference=0){
  const width=rows[0].length;
  assert(rows.every(r=>r.length===width));
  const keys=[...new Set(rows.flatMap(r=>Object.keys(r[0])))];
  const result={};
  for(const k of keys){
    const valid=rows.filter(row=>k in row[0]);
    const columns=Array.from({length:width},(_,i)=>valid.map(r=>r[i][k]));
    assert(columns.every(c=>c.every(Number.isFinite)));
    result[k]={estimates:columns.map(stats),vsReference:columns.map((col,i)=>i===reference?null:
      compare(col.map((v,j)=>v-columns[reference][j])))};
  }
  return result;
}
export function distribution(rows){
  const freq=new Map();
  for(const row of rows)for(const id of row.slice(0,10))freq.set(id,1+(freq.get(id)||0));
  const n=rows.length*10;
  const fractions=[...freq.values()].sort((a,b)=>b-a).map(v=>v/n);
  return {reached:freq.size,top3Share:round(sum(fractions.slice(0,3))),
    effectiveTitles:round(Math.exp(-sum(fractions.map(v=>v*Math.log(v)))))};
}
