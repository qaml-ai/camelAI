/**
 * Pieces shared by the dispatcher's styled HTML pages (error pages and the
 * public page at the bare app domain): the font stylesheet, HTML escaping and
 * the animated radial dot-grid background.
 */

/** Escape a string for HTML text and double-quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Figtree and Geist Mono from Google Fonts. `optional` never swaps fonts after
 * first paint (no layout shift); `swap` always ends on the brand fonts.
 */
export function fontStylesheetLinks(display: 'swap' | 'optional'): string {
  return `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Figtree:ital,wght@0,300..900;1,300..900&family=Geist+Mono:wght@100..900&display=${display}" rel="stylesheet">`;
}

/** The background's container; place it first in <body>. */
export const RADIAL_GRID_MARKUP = '<div id="bg-wrap" aria-hidden="true"><canvas id="bg"></canvas></div>';

/** Positions the background behind the page. */
export const RADIAL_GRID_CSS = '#bg-wrap{position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none}\n#bg-wrap canvas{display:block}';

/**
 * Draws the background (ported from the app's RadialGridBackground component).
 * Optional CSS custom properties on #bg-wrap theme it: `--grid-ink` (an "r,g,b"
 * triple, default 250,250,250) and `--grid-opacity` (default 0.3). It draws a
 * still grid under prefers-reduced-motion, and pulses fade out around elements
 * marked `data-calm` so text always sits on plain dots.
 */
export const RADIAL_GRID_SCRIPT = `(function(){
var w=document.getElementById('bg-wrap'),c=document.getElementById('bg');
var ctx=c.getContext&&c.getContext('2d');if(!ctx)return;
var dpr=Math.min(window.devicePixelRatio||1,2);
var sp=28,pts=[],pls=[],W=0,H=0,col='rgb(250,250,250)',OP=0.3,raf=0,timer=0,lt=0;
var mm=function(q){return window.matchMedia?window.matchMedia(q):null;};
var still=mm('(prefers-reduced-motion: reduce)'),light=mm('(prefers-color-scheme: light)');
var calm=document.querySelectorAll('[data-calm]'),zs=[];

function ink(){
  var s=getComputedStyle(w),v=s.getPropertyValue('--grid-ink').trim(),o=parseFloat(s.getPropertyValue('--grid-opacity'));
  col=v?'rgb('+v+')':'rgb(250,250,250)';OP=isNaN(o)?0.3:o;
}
function resize(){
  W=w.clientWidth;H=w.clientHeight;
  c.width=Math.floor(W*dpr);c.height=Math.floor(H*dpr);
  c.style.width=W+'px';c.style.height=H+'px';
  pts=[];
  for(var y=-sp;y<=H+sp;y+=sp)
    for(var x=-sp;x<=W+sp;x+=sp)
      pts.push({x:x,y:y});
  if(!raf)frame(0);
}
function spawn(){
  if(!W||!H)return;
  pls.push({x:Math.random()*W,y:Math.random()*H,age:0,
    dur:2500+Math.random()*2000,
    mr:Math.min(W,H)*(0.3+Math.random()*0.4)});
}
// Pulses fade out near [data-calm] elements, so text always sits on plain dots.
function zones(){
  zs=[];
  for(var k=0;k<calm.length;k++){var r=calm[k].getBoundingClientRect();zs.push(r.left-8,r.top-8,r.right+8,r.bottom+8);}
}
function quiet(x,y){
  var f=1;
  for(var k=0;k<zs.length;k+=4){
    var ex=Math.max(zs[k]-x,0,x-zs[k+2]),ey=Math.max(zs[k+1]-y,0,y-zs[k+3]);
    f=Math.min(f,Math.hypot(ex,ey)/48);
  }
  return f;
}
function frame(t){
  var dt=lt?t-lt:16;lt=t;
  if(pls.length&&calm.length)zones();else zs=[];
  var dx=raf?Math.sin(t*0.0003)*4:0,dy=raf?Math.cos(t*0.00025)*4:0;
  for(var i=pls.length-1;i>=0;i--){pls[i].age+=dt;if(pls[i].age>pls[i].dur)pls.splice(i,1);}
  ctx.clearRect(0,0,c.width,c.height);
  ctx.lineCap='round';ctx.fillStyle=col;ctx.strokeStyle=col;
  for(var i=0;i<pts.length;i++){
    var px=pts[i].x+dx,py=pts[i].y+dy,mi=0,ma=0;
    for(var j=0;j<pls.length;j++){
      var p=pls[j],ddx=px-p.x,ddy=py-p.y;
      var d=Math.hypot(ddx,ddy);
      var en=Math.sin(p.age/p.dur*Math.PI),cr=p.mr*en;
      if(d<cr){var f=1-d/cr,inf=f*f*en;if(inf>mi){mi=inf;ma=Math.atan2(ddy,ddx);}}
    }
    if(mi>=0.05&&zs.length)mi*=quiet(px,py);
    if(mi<0.05){
      ctx.globalAlpha=0.4*OP;
      ctx.beginPath();ctx.arc(px*dpr,py*dpr,1.25*dpr,0,Math.PI*2);ctx.fill();
      continue;
    }
    var half=(6+mi*14)/2,cs=Math.cos(ma),sn=Math.sin(ma);
    ctx.globalAlpha=(0.35+mi*0.5)*OP;ctx.lineWidth=(1+mi*1.5)*dpr;
    ctx.beginPath();
    ctx.moveTo((px-cs*half)*dpr,(py-sn*half)*dpr);
    ctx.lineTo((px+cs*half)*dpr,(py+sn*half)*dpr);
    ctx.stroke();
  }
  ctx.globalAlpha=1;
}
function loop(t){raf=requestAnimationFrame(loop);frame(t);}
function start(){
  if(raf)return;
  setTimeout(spawn,100);setTimeout(spawn,900);
  timer=setInterval(function(){if(pls.length<3)spawn();},1500);
  raf=requestAnimationFrame(loop);
}
function stop(){
  cancelAnimationFrame(raf);clearInterval(timer);raf=0;timer=0;pls=[];lt=0;frame(0);
}
function motion(){if(still&&still.matches)stop();else start();}
function listen(q,fn){if(!q)return;if(q.addEventListener)q.addEventListener('change',fn);else if(q.addListener)q.addListener(fn);}

ink();resize();motion();
window.addEventListener('resize',resize);
listen(still,motion);
listen(light,function(){ink();if(!raf)frame(0);});
})();`;
