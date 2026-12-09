/* ===== Booking rules: the SAME code runs in the page and on the server (Rules.gs) ===== */
const Rules=(()=>{
  const H0=7,H1=21,MAXDAYS=61;
  const pad=n=>String(n).padStart(2,'0');
  const mins=t=>{const p=String(t).split(':');return Number(p[0])*60+Number(p[1])};
  const iso=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());
  const parse=s=>{const p=String(s).split('-');return new Date(Number(p[0]),Number(p[1])-1,Number(p[2]),12)};
  // every date from "from" to "to", inclusive
  const range=(from,to)=>{
    const out=[];if(!from)return out;to=to||from;if(to<from)return out;
    const d=parse(from);
    while(iso(d)<=to&&out.length<=MAXDAYS+1){out.push(iso(d));d.setDate(d.getDate()+1)}
    return out;
  };
  // one {date,start,end} per reserved day (older requests: same time on every day of the range)
  const daysOf=b=>(b.days&&b.days.length)?b.days:range(b.date,b.dateTo||b.date).map(d=>({date:d,start:b.start,end:b.end}));
  const live=b=>b.status==='approved'||b.status==='pending';
  const clashDay=(x,y)=>x.date===y.date&&mins(x.start)<mins(y.end)&&mins(y.start)<mins(x.end);
  const conflict=(a,b)=>a.room===b.room&&daysOf(a).some(x=>daysOf(b).some(y=>clashDay(x,y)));
  // what is already taken in one room on one calendar day
  const busyOn=(list,room,date,exId)=>{
    const out=[];
    list.forEach(o=>{
      if(o.id===exId||!live(o)||o.room!==room)return;
      daysOf(o).forEach(d=>{if(d.date===date)out.push({id:o.id,start:d.start,end:d.end,status:o.status,who:o.who})});
    });
    return out.sort((a,b)=>mins(a.start)-mins(b.start));
  };
  // the 30-minute slots of one day: taken (already booked), past (time already gone today) or free
  // nowM = minutes since midnight when "date" is today, otherwise -1
  const slots=(list,room,date,nowM,exId)=>{
    const busy=busyOn(list,room,date,exId),out=[];
    for(let t=H0*60;t<H1*60;t+=30){
      const taken=busy.some(o=>mins(o.start)<t+30&&t<mins(o.end)),past=nowM>=0&&t<nowM;
      out.push({t,taken,past,free:!taken&&!past});
    }
    return out;
  };
  // returns '' when the request is valid, otherwise a message for the requester
  const validate=(b,list,today,f,nowM)=>{
    f=f||{};const D=f.date||(x=>x),T=f.time||(x=>x);
    const to=b.dateTo||b.date;
    if(!b.date||to<b.date)return 'The \u201cTo\u201d date must be the same as or after the \u201cFrom\u201d date.';
    const days=daysOf(b);
    if(days.length>MAXDAYS)return 'You can reserve up to '+MAXDAYS+' days at a time. Please shorten the range.';
    if(b.date<today)return 'Choose today or a future date.';
    if(b.days&&b.days.length&&b.days.map(d=>d.date).join()!==range(b.date,to).join())return 'The daily schedule does not match the dates.';
    for(const d of days){
      if(!d.start||!d.end)return 'Pick a start and end time for every day.';
      if(mins(d.end)<=mins(d.start))return 'On '+D(d.date)+', the end time must be after the start time.';
      if(d.date===today&&nowM>=0&&mins(d.start)<nowM)return 'The start time on '+D(d.date)+' has already passed. Pick a later time.';
      if(mins(d.start)<H0*60||mins(d.end)>H1*60)return 'Rooms can be requested between 7:00 AM and 9:00 PM.';
      const c=busyOn(list,b.room,d.date,b.id).find(o=>mins(d.start)<mins(o.end)&&mins(o.start)<mins(d.end));
      if(c)return b.room+' is already '+(c.status==='approved'?'booked':'requested')+' on '+D(d.date)+', '+T(c.start)+' - '+T(c.end)+'. Choose another time or day.';
    }
    return '';
  };
  return {H0,H1,MAXDAYS,mins,iso,parse,range,daysOf,live,conflict,busyOn,slots,validate};
})();
module.exports = Rules;
