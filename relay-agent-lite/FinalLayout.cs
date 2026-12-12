using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.IO;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace SupraAgentLite {
    internal sealed partial class MainForm {
        // Owner-approved E542 neutral palette. Use color only for primary
        // actions, destructive action and the small readiness indicator.
        private static readonly Color Blue=Color.FromArgb(35,90,145),
            Green=Color.FromArgb(36,97,63),Amber=Color.FromArgb(139,88,30),Red=Color.FromArgb(165,44,48),
            Surface=Color.FromArgb(244,245,247),Border=Color.FromArgb(213,218,224),Ink=Color.FromArgb(32,37,43),
            Muted=Color.FromArgb(97,107,119),Selection=Color.FromArgb(231,239,248);
        private readonly Label picklistLabel=new Label{Text="Picklist:",AutoSize=true,Anchor=AnchorStyles.Left};
        private readonly Label readinessDot=new Label{Text="●",AutoSize=true,Margin=new Padding(0,4,5,0)};
        private readonly Label emptyRoster=new Label{Dock=DockStyle.Fill,TextAlign=ContentAlignment.MiddleCenter,ForeColor=Muted,BackColor=Color.White,BorderStyle=BorderStyle.FixedSingle};
        private static Label Heading(string text,int size=11) => new Label{Text=text,AutoSize=true,Font=new Font("Segoe UI",size,FontStyle.Bold),ForeColor=Ink,Margin=new Padding(0,2,8,8)};
        private static FlowLayoutPanel Strip() => new FlowLayoutPanel{Dock=DockStyle.Fill,AutoSize=true,WrapContents=true,Padding=new Padding(6),Margin=Padding.Empty,BackColor=Color.Transparent};
        private static void Style(Button b,Color color,bool outline=false,int height=34){
            b.AutoSize=true;b.AutoSizeMode=AutoSizeMode.GrowAndShrink;b.Height=height;b.MinimumSize=new Size(0,height);b.Padding=new Padding(8,0,8,0);
            b.Margin=new Padding(3,2,3,2);b.FlatStyle=FlatStyle.Flat;b.FlatAppearance.BorderSize=1;
            b.Font=new Font("Segoe UI",9.5f,FontStyle.Regular);b.UseVisualStyleBackColor=false;
            Action apply=()=>{
                b.FlatAppearance.BorderColor=!b.Enabled?Color.FromArgb(220,224,229):outline?(color==Red?Color.FromArgb(200,164,166):Color.FromArgb(198,205,213)):color;
                b.BackColor=!b.Enabled?Color.FromArgb(242,243,245):outline?Color.White:color;
                b.ForeColor=!b.Enabled?Color.FromArgb(154,162,171):outline?(color==Red?Red:Ink):Color.White;
            };
            b.EnabledChanged+=(s,e)=>apply();apply();
        }
        // Native single-line hint, no synthetic input text or browser dependency.
        [DllImport("user32.dll",CharSet=CharSet.Unicode)]
        private static extern IntPtr SendMessage(IntPtr handle,int message,IntPtr wParam,string lParam);
        private static void Cue(TextBox box,string label){
            box.AccessibleName=label;
            box.HandleCreated+=(s,e)=>SendMessage(box.Handle,0x1501,IntPtr.Zero,label);
            if(box.IsHandleCreated)SendMessage(box.Handle,0x1501,IntPtr.Zero,label);
        }
        private static TableLayoutPanel Card(int rows=2){
            var t=new TableLayoutPanel{ColumnCount=1,RowCount=rows,Dock=DockStyle.Fill,BackColor=Color.White,Padding=new Padding(13,10,13,10),Margin=new Padding(5),AutoSize=false,CellBorderStyle=TableLayoutPanelCellBorderStyle.None};
            t.Paint+=(s,e)=>{if(t.Width>1&&t.Height>1)using(var pen=new Pen(Border))e.Graphics.DrawRectangle(pen,0,0,t.Width-1,t.Height-1);};
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));return t;
        }
        private void BuildFinalLayout(){
            BackColor=Surface;ForeColor=Ink;
            var root=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=1,RowCount=5,BackColor=Surface,Padding=Padding.Empty};
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute,62));root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute,128));root.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));Controls.Add(root);
            var header=new TableLayoutPanel{ColumnCount=2,RowCount=1,Dock=DockStyle.Fill,AutoSize=false,BackColor=Color.White,Padding=new Padding(18,7,18,7),Margin=Padding.Empty};
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            var brand=Strip();brand.WrapContents=false;brand.Padding=Padding.Empty;
            if(appIcon!=null)brand.Controls.Add(new PictureBox{Image=appIcon.ToBitmap(),SizeMode=PictureBoxSizeMode.Zoom,Size=new Size(48,48),Margin=new Padding(0,0,10,0)});
            var title=Heading("SUPRA Agent",17);title.ForeColor=Ink;title.Margin=new Padding(0,9,6,0);brand.Controls.Add(title);
            var liteTitle=Heading("Lite",17);liteTitle.Font=new Font("Segoe UI",17,FontStyle.Regular);liteTitle.ForeColor=Muted;liteTitle.Margin=new Padding(0,9,0,0);brand.Controls.Add(liteTitle);header.Controls.Add(brand,0,0);
            var headActions=Strip();headActions.FlowDirection=FlowDirection.RightToLeft;headActions.WrapContents=false;headActions.Padding=Padding.Empty;headActions.Anchor=AnchorStyles.Right;Style(exit,Ink,true);Style(logout,Ink,true);
            headActions.Controls.Add(exit);headActions.Controls.Add(logout);var account=Strip();account.Padding=Padding.Empty;identity.ForeColor=Ink;identity.Font=new Font("Segoe UI",9,FontStyle.Bold);identity.MaximumSize=new Size(200,0);identity.Margin=new Padding(4,10,6,0);account.Controls.Add(identity);accountPanel=account;headActions.Controls.Add(accountPanel);header.Controls.Add(headActions,1,0);root.Controls.Add(header,0,0);
            username.Width=150;password.Width=150;input.Width=190;search.Width=136;
            foreach(var tb in new[]{username,password,input,search}){tb.Font=new Font("Segoe UI",10);tb.BorderStyle=BorderStyle.FixedSingle;tb.AutoSize=true;tb.Anchor=AnchorStyles.None;tb.Margin=new Padding(3,2,3,2);}
            Cue(input,"Nhập hoặc quét mã Picklist");Cue(search,"Tìm Picker");
            var auth=Strip();auth.BackColor=Color.White;auth.Padding=new Padding(12,6,12,6);auth.Margin=new Padding(16,12,16,0);
            var loginBar=Strip();loginBar.Padding=Padding.Empty;Add(loginBar,new Label{Text="Tài khoản",AutoSize=true,Anchor=AnchorStyles.None,Margin=new Padding(0,2,4,2)},username,new Label{Text="Mật khẩu / OTP",AutoSize=true,Anchor=AnchorStyles.None,Margin=new Padding(6,2,4,2)},password,login,otp);
            Style(login,Blue);Style(otp,Blue,true);login.Anchor=AnchorStyles.None;otp.Anchor=AnchorStyles.None;loginPanel=loginBar;auth.Controls.Add(loginPanel);
            root.Controls.Add(auth,0,1);
            var top=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=2,RowCount=1,Padding=new Padding(7,4,7,0),Margin=Padding.Empty};
            top.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,55));top.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,45));
            top.Padding=new Padding(11,7,11,0);
            var pick=Card();pick.RowStyles.Add(new RowStyle(SizeType.AutoSize));pick.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            pick.Controls.Add(Heading("Xử lý Picklist",11),0,0);var entry=new TableLayoutPanel{Dock=DockStyle.Top,AutoSize=true,AutoSizeMode=AutoSizeMode.GrowAndShrink,ColumnCount=3,RowCount=1,Margin=Padding.Empty};
            entry.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            entry.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));entry.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));entry.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            picklistLabel.Margin=new Padding(3,2,3,2);entry.Controls.Add(picklistLabel,0,0);input.Dock=DockStyle.None;input.Anchor=AnchorStyles.Left|AnchorStyles.Right;input.Margin=new Padding(5,2,5,2);entry.Controls.Add(input,1,0);Style(submit,Blue);submit.Anchor=AnchorStyles.Right;entry.Controls.Add(submit,2,0);pick.Controls.Add(entry,0,1);top.Controls.Add(pick,0,0);
            var state=Card();state.RowStyles.Add(new RowStyle(SizeType.AutoSize));state.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            primaryStatus.Font=new Font("Segoe UI",11,FontStyle.Bold);primaryStatus.Margin=new Padding(0,1,0,4);
            var stateHeading=Strip();stateHeading.Padding=Padding.Empty;stateHeading.WrapContents=false;stateHeading.Controls.Add(readinessDot);stateHeading.Controls.Add(primaryStatus);state.Controls.Add(stateHeading,0,0);
            var stateLine=new TableLayoutPanel{Dock=DockStyle.Fill,ColumnCount=2,RowCount=2,Margin=Padding.Empty};
            stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            stateLine.RowStyles.Add(new RowStyle(SizeType.AutoSize));stateLine.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            status.AutoSize=false;status.Dock=DockStyle.Fill;status.AutoEllipsis=true;status.TextAlign=ContentAlignment.MiddleLeft;status.ForeColor=Ink;status.Font=new Font("Segoe UI",9);
            Style(recover,Ink,true,28);recover.Anchor=AnchorStyles.Right;syncStatus.AutoSize=false;syncStatus.Height=22;syncStatus.Dock=DockStyle.Fill;syncStatus.AutoEllipsis=true;syncStatus.ForeColor=Muted;syncStatus.Font=new Font("Segoe UI",9,FontStyle.Regular);
            stateLine.Controls.Add(syncStatus,0,0);stateLine.SetColumnSpan(syncStatus,2);stateLine.Controls.Add(status,0,1);stateLine.Controls.Add(recover,1,1);state.Controls.Add(stateLine,0,1);top.Controls.Add(state,1,0);root.Controls.Add(top,0,2);
            var devices=Card(3);devices.Margin=new Padding(16,12,16,12);devices.Padding=new Padding(12,10,12,10);
            devices.RowStyles.Add(new RowStyle(SizeType.AutoSize));devices.RowStyles.Add(new RowStyle(SizeType.AutoSize));devices.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            devices.Controls.Add(Heading("Danh sách PDA Picker",11),0,0);
            var filter=Strip();filter.Padding=Padding.Empty;
            Style(refresh,Ink,true);Style(call,Ink,true);Style(chat,Ink,true);Style(end,Ink,true);Style(kick,Red,true);Style(unlock,Ink,true);
            Add(filter,search,refresh,call,chat,end,kick,unlock);foreach(Control control in filter.Controls)control.Anchor=AnchorStyles.None;devices.Controls.Add(filter,0,1);
            roster.EnableHeadersVisualStyles=false;roster.BorderStyle=BorderStyle.FixedSingle;roster.GridColor=Border;roster.BackgroundColor=Color.White;
            roster.ColumnHeadersHeight=34;roster.ColumnHeadersHeightSizeMode=DataGridViewColumnHeadersHeightSizeMode.DisableResizing;
            roster.ColumnHeadersDefaultCellStyle.BackColor=Color.FromArgb(238,240,243);roster.ColumnHeadersDefaultCellStyle.ForeColor=Color.FromArgb(63,73,84);
            roster.ColumnHeadersDefaultCellStyle.SelectionBackColor=Color.FromArgb(238,240,243);
            roster.ColumnHeadersDefaultCellStyle.SelectionForeColor=Color.FromArgb(63,73,84);
            roster.ColumnHeadersDefaultCellStyle.Font=new Font("Segoe UI",9,FontStyle.Bold);
            roster.DefaultCellStyle.ForeColor=Ink;roster.DefaultCellStyle.BackColor=Color.White;roster.DefaultCellStyle.SelectionBackColor=Selection;roster.DefaultCellStyle.SelectionForeColor=Ink;
            roster.DefaultCellStyle.Font=new Font("Segoe UI",9);roster.CellBorderStyle=DataGridViewCellBorderStyle.SingleHorizontal;roster.ScrollBars=ScrollBars.Both;
            roster.AlternatingRowsDefaultCellStyle.BackColor=Color.FromArgb(250,251,252);roster.RowTemplate.Height=34;roster.AllowUserToResizeRows=false;
            var rosterArea=new Panel{Dock=DockStyle.Fill,Margin=Padding.Empty,BackColor=Color.White};
            rosterArea.Controls.Add(roster);rosterArea.Controls.Add(emptyRoster);emptyRoster.BringToFront();
            devices.Controls.Add(rosterArea,0,2);root.Controls.Add(devices,0,3);
            var footer=new TableLayoutPanel{Dock=DockStyle.Fill,AutoSize=true,ColumnCount=2,RowCount=1,BackColor=Color.White,Padding=new Padding(17,5,17,5),Margin=Padding.Empty};
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            startup.Margin=new Padding(0,9,18,0);startup.Anchor=AnchorStyles.Left;startup.Font=new Font("Segoe UI",9);
            footer.Controls.Add(startup,0,0);
            var footerActions=Strip();footerActions.Padding=Padding.Empty;footerActions.WrapContents=false;Style(update,Ink,true,30);Style(logs,Ink,true,30);
            Add(footerActions,update,logs,new Label{Text="Phiên bản: "+LiteApi.ClientVersion,ForeColor=Muted,AutoSize=true,Margin=new Padding(7,9,0,0),Font=new Font("Segoe UI",9)});
            footer.Controls.Add(footerActions,1,0);root.Controls.Add(footer,0,4);
        }
        private void UpdateFinalLayoutState(bool logged){
            readinessDot.ForeColor=!logged?Color.FromArgb(163,169,175):ready?Green:Amber;
            primaryStatus.ForeColor=Ink;
            bool hasRoster=logged&&rosterSignature!="";
            roster.Visible=hasRoster;
            emptyRoster.Text=!logged?"Đăng nhập để xem danh sách PDA Picker":"Chưa có danh sách PDA Picker";
            emptyRoster.Visible=!hasRoster;
        }
        internal bool FinalLayoutSelfTest(){
            var buttons=new[]{submit,kick,call,logout};
            var old=buttons.Select(b=>b.Enabled).ToArray();
            var disabled=submit.BackColor==Color.FromArgb(242,243,245)&&kick.BackColor==Color.FromArgb(242,243,245);
            try{
                foreach(var b in buttons)b.Enabled=true;
                return disabled&&BackColor==Surface&&submit.BackColor==Blue&&submit.ForeColor==Color.White&&
                    kick.BackColor==Color.White&&kick.ForeColor==Red&&kick.FlatAppearance.BorderSize==1&&
                    call.BackColor==Color.White&&logout.BackColor==Color.White&&roster.RowTemplate.Height==34&&
                    roster.ColumnHeadersHeight==34&&roster.Columns.Count==7&&
                    roster.Columns.Cast<DataGridViewColumn>().Sum(c=>c.MinimumWidth)==708&&
                    roster.ColumnHeadersDefaultCellStyle.SelectionBackColor==roster.ColumnHeadersDefaultCellStyle.BackColor&&
                    roster.ColumnHeadersDefaultCellStyle.SelectionForeColor==roster.ColumnHeadersDefaultCellStyle.ForeColor&&
                    roster.DefaultCellStyle.SelectionBackColor==Selection&&MinimumSize.Width==850&&MinimumSize.Height==550;
            }finally{for(int i=0;i<buttons.Length;i++)buttons[i].Enabled=old[i];}
        }
        // Only called by the isolated --self-test invocation with a requested
        // output directory. No authenticated session, business call or real data.
        internal void CaptureFinalLayoutEvidence(string directory){
            if(!visualFixture||api.Session!=null)throw new InvalidOperationException("LAYOUT_FIXTURE_ONLY");
            Directory.CreateDirectory(directory);
            layoutEvidenceActive=true;
            try{
                Show();Application.DoEvents();
                Action<string,int,int> capture=(name,width,height)=>{
                    Size=new Size(width,height);PerformLayout();Application.DoEvents();
                    if(roster.Parent.ClientSize.Width<300||roster.Parent.ClientSize.Height<70)
                        throw new InvalidOperationException("LAYOUT_ROSTER_CLIPPED");
                    var centers=new Control[]{picklistLabel,input,submit}.Select(c=>c.Top*2+c.Height).ToArray();
                    if(centers.Max()-centers.Min()>8)throw new InvalidOperationException("LAYOUT_PICKLIST_VERTICAL_ALIGNMENT");
                    using(var bitmap=new Bitmap(Width,Height)){
                        DrawToBitmap(bitmap,new Rectangle(0,0,Width,Height));
                        // Hosted desktop may cap the requested window size. Record actual pixels.
                        var actual=name.Substring(0,name.LastIndexOf('-')+1)+Width+"x"+Height;
                        bitmap.Save(Path.Combine(directory,actual+".png"),ImageFormat.Png);
                    }
                };
                capture("guest-1150x720",1150,720);
                loginPanel.Visible=false;loginPanel.Parent.Visible=false;accountPanel.Visible=true;logout.Visible=true;
                identity.Text="Quản trị viên mẫu";ready=true;primaryStatus.Text="PRIMARY sẵn sàng";
                syncStatus.Text="Picker realtime · Đối soát 5 phút";status.Text="Kết nối · PRIMARY sẵn sàng";
                rosterSignature="synthetic-layout-only";UpdateFinalLayoutState(true);
                foreach(var b in new[]{submit,refresh,call,chat,kick,unlock,logout,recover})b.Enabled=true;
                input.Enabled=true;recover.Visible=true;startup.Checked=true;
                roster.Rows.Clear();
                roster.Rows.Add("NV001","Nhân viên mẫu 01","Đơn vị A","vc129","12/12 02:05:12","12/12 02:38:10","PDA sẵn sàng");
                roster.Rows.Add("NV002","Nhân viên mẫu 02","Đơn vị A","vc129","12/12 02:07:19","12/12 02:37:08","Đang gọi");
                roster.Rows.Add("NV003","Nhân viên mẫu 03","Đơn vị B","vc129","12/12 02:12:04","12/12 02:36:52","PDA sẵn sàng");
                roster.ClearSelection();roster.Rows[0].Selected=true;
                capture("signed-in-fixture-1150x720",1150,720);
                capture("signed-in-fixture-850x550",850,550);
                ready=false;rosterSignature="";roster.Rows.Clear();primaryStatus.Text="PRIMARY chưa sẵn sàng";
                status.Text="Lỗi: ROSTER_UNAVAILABLE";syncStatus.Text="Đối soát khi mở · 5 phút";UpdateFinalLayoutState(true);
                submit.Enabled=false;input.Enabled=false;call.Enabled=false;chat.Enabled=false;kick.Enabled=false;
                capture("unavailable-fixture-1150x720",1150,720);
            }finally{Hide();layoutEvidenceActive=false;}
        }
        private async Task UnlockPicker(){
            if(api.Session==null||busyAuth||busyRoster||busyUpdate)return;
            var instance=api.Session.Instance;busyRoster=true;Buttons();
            try{
                var result=await api.Relay("locks");if(LocalState.Get(result,"status")!="OK")throw new ApiException(0,"LOCK_LIST_UNAVAILABLE");
                var rows=((System.Collections.IEnumerable)result["rows"]).Cast<object>().Select(LocalState.Map).Where(r=>r!=null).ToList();
                if(rows.Count==0){status.Text="Không có Picker đang bị khóa";return;}
                using(var dialog=new Form{Text="Mở khóa Picker",Size=new Size(660,380),MinimumSize=new Size(520,300),StartPosition=FormStartPosition.CenterParent,Font=Font,BackColor=Surface}){
                    var grid=Grid();grid.Columns.Add("User","Tài khoản Picker");grid.Columns.Add("Level","Mức khóa");grid.Columns.Add("Until","Tự mở khóa lúc");grid.RowTemplate.Height=32;
                    foreach(var r in rows){if(!long.TryParse(LocalState.Get(r,"locked_until_ms"),out var until)||until<=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())continue;
                        var i=grid.Rows.Add(LocalState.Get(r,"user_id"),LocalState.Get(r,"lock_level"),DateTimeOffset.FromUnixTimeMilliseconds(until).ToLocalTime().ToString("dd/MM/yyyy HH:mm"));grid.Rows[i].Tag=r;}
                    var bar=Strip();bar.Dock=DockStyle.Bottom;var ok=new Button{Text="Mở khóa đã chọn",DialogResult=DialogResult.OK};Style(ok,Blue);bar.Controls.Add(ok);
                    dialog.Controls.Add(grid);dialog.Controls.Add(bar);dialog.AcceptButton=ok;
                    if(dialog.ShowDialog(this)!=DialogResult.OK||!(grid.CurrentRow?.Tag is Dictionary<string,object> chosen)||api.Session?.Instance!=instance)return;
                    if(MessageBox.Show(this,"Mở khóa ngay cho Picker "+LocalState.Get(chosen,"user_id")+"?","Xác nhận",MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes||api.Session?.Instance!=instance)return;
                    var response=await api.Relay("unlock",new{key=LocalState.Get(chosen,"key"),update_time=LocalState.Get(chosen,"update_time")});
                    if(LocalState.Get(response,"status")!="OK")throw new ApiException(0,"UNLOCK_"+LocalState.Get(response,"status"));
                    status.Text="Đã mở khóa Picker";
                }
            }finally{busyRoster=false;Buttons();}
        }
    }
}
